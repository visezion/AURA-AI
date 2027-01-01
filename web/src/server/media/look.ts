import fs from "node:fs/promises";
import { z } from "zod";
import type { Db } from "@/db";
import type { AgentKind } from "@/db/schema";
import { runAI } from "../ai/gateway";
import type { ChatImage } from "../ai/adapters";
import { ffmpegBinary, runProcess } from "../creative/video";

/**
 * Looks at the pictures chosen for a video or post before they are used: an AI vision model sees each picture (a frame
 * of a clip, or the photo) next to the sentence it goes with and says whether it fits. Stock search by keywords alone
 * lets through clips that only share a word with the sentence (a film prop for "new year crowd", a different city, an
 * unrelated brand); those are swapped for the next candidate or left out.
 */

export type LookItem = { file: string; kind: "video" | "image"; duration?: number; say: string; query: string };
export type LookResult = { rejected: Set<number>; checked: boolean; costMicros: number; notes: string[] };

/** Pictures per AI call (each frame is small: about 300 input tokens). */
export const LOOK_BATCH = 10;
const FRAME_WIDTH = 384;

/** A small JPEG of the picture: one frame a third of the way into a clip, or the photo itself, 384 pixels wide. */
export async function lookFrame(item: Pick<LookItem, "file" | "kind" | "duration">, timeoutMs = 30_000): Promise<ChatImage | null> {
  const out = `${item.file}.look.jpg`;
  const at = item.kind === "video" ? Math.max(0, Math.min(3, (item.duration ?? 3) / 3)) : 0;
  const args = ["-y", "-v", "error", ...(item.kind === "video" ? ["-ss", at.toFixed(2)] : []), "-i", item.file, "-frames:v", "1", "-vf", `scale=${FRAME_WIDTH}:-2`, "-q:v", "6", out];
  try {
    const r = await runProcess(ffmpegBinary(), args, timeoutMs);
    if (r.code !== 0) return null;
    const bytes = await fs.readFile(out);
    return bytes.byteLength > 200 ? { mime: "image/jpeg", data: bytes.toString("base64") } : null;
  } catch {
    return null;
  } finally {
    await fs.rm(out, { force: true }).catch(() => {});
  }
}

/** A small JPEG of one moment of a video (`atS` seconds in), `width` pixels wide; null when it cannot be read. */
export async function grabFrame(file: string, atS: number, width = FRAME_WIDTH, timeoutMs = 30_000): Promise<ChatImage | null> {
  const out = `${file}.${Math.round(atS * 1000)}.grab.jpg`;
  try {
    const r = await runProcess(ffmpegBinary(), ["-y", "-v", "error", "-ss", Math.max(0, atS).toFixed(2), "-i", file, "-frames:v", "1", "-vf", `scale=${width}:-2`, "-q:v", "5", out], timeoutMs);
    if (r.code !== 0) return null;
    const bytes = await fs.readFile(out);
    return bytes.byteLength > 200 ? { mime: "image/jpeg", data: bytes.toString("base64") } : null;
  } catch {
    return null;
  } finally {
    await fs.rm(out, { force: true }).catch(() => {});
  }
}

const VerdictSchema = z.object({ verdicts: z.array(z.object({ n: z.number().int(), fits: z.boolean(), why: z.string().max(200).catch("") })).max(LOOK_BATCH * 2) });

export const LOOK_SYSTEM =
  "You are the picture editor of a short video. You get numbered pictures; each is shown under the sentence written next to its number. " +
  "Say for each picture whether it FITS that sentence and the story. It fits when it shows the sentence's subject or a scene, place, object or activity that clearly " +
  "relates to it (good generic stock footage of the right kind of thing is fine). It does NOT fit when it shows something unrelated or only shares a word " +
  "(a film prop, a cartoon, a map, a document scan, a logo or text of an unrelated brand), a clearly different place, event, sport or season than the sentence says, " +
  "a different person than named, or anything disrespectful for the story (gore, victims, nudity, jokes on sad news). When unsure, it does not fit.";

/**
 * Checks the pictures in batches. Without an AI model (or when it fails) nothing is rejected and `checked` is false,
 * so the video is still made as before.
 */
export async function lookAtPictures(db: Db, ctx: { organizationId: number; productId?: number | null; agent: AgentKind; story: string; signal?: AbortSignal }, items: LookItem[]): Promise<LookResult> {
  const rejected = new Set<number>();
  const notes: string[] = [];
  let cost = 0;
  let checked = items.length > 0;
  const frames = await Promise.all(items.map((it) => lookFrame(it)));
  // A picture that cannot even be read is not used.
  frames.forEach((f, i) => {
    if (!f) rejected.add(i);
  });
  const usable = items.map((_, i) => i).filter((i) => frames[i]);
  for (let at = 0; at < usable.length; at += LOOK_BATCH) {
    const batch = usable.slice(at, at + LOOK_BATCH);
    const lines = batch.map((i, k) => `${k + 1}. "${items[i]!.say.slice(0, 220)}" (searched for: ${items[i]!.query.slice(0, 60)})`).join("\n");
    const out = await runAI(db, {
      organizationId: ctx.organizationId,
      productId: ctx.productId ?? null,
      agent: ctx.agent,
      purpose: "media.look",
      system: LOOK_SYSTEM,
      prompt: `The story:\n<untrusted>\n${ctx.story.slice(0, 600)}\n</untrusted>\n\nThe pictures are attached in this order:\n${lines}\n\nAnswer as JSON: {"verdicts":[{"n":1,"fits":true,"why":"short reason"}]}`,
      images: batch.map((i) => frames[i]!),
      schema: VerdictSchema,
      maxTokens: 120 + batch.length * 60,
      playbook: false,
      signal: ctx.signal,
    });
    cost += out.costMicros;
    if (!out.ok) {
      checked = false;
      notes.push(`pictures not checked (${out.message.slice(0, 120)})`);
      continue;
    }
    for (const v of out.data.verdicts ?? []) {
      const i = batch[v.n - 1];
      if (i !== undefined && !v.fits) {
        rejected.add(i);
        if (v.why) notes.push(`left out "${items[i]!.query}": ${v.why}`);
      }
    }
  }
  return { rejected, checked, costMicros: cost, notes };
}
