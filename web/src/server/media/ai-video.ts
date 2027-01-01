import { and, desc, eq, gte, sql } from "drizzle-orm";
import type { Db } from "@/db";
import { aiUsage, type NewsShortsSettings } from "@/db/schema";
import { safeFetchBytes } from "../safe-fetch";
import type { ImageGenKeys } from "./flux";

/**
 * Real AI-generated video clips (moving footage made from a description) for news Shorts, through the owner's
 * Cloudflare account: Pruna P-Video, about $0.02 per second at 720p, vertical 9:16. Paid per clip, so every clip is
 * recorded in AI usage and a daily cap (Settings › News Shorts) is never passed. Clips are illustrative b-roll of a
 * scene, never a depiction of the real event or of real people, are labelled "AI-generated video" on screen, and a
 * video that contains any is marked as altered or synthetic content on YouTube.
 */

export const AI_VIDEO_MODEL = "pruna/p-video";
/** $0.02 per second of 720p video, in micro-dollars. */
export const AI_VIDEO_MICROS_PER_S = 20_000;
export const AI_VIDEO_MODES = ["off", "fallback", "key", "all"] as const;
export type AiVideoMode = (typeof AI_VIDEO_MODES)[number];
export const DEFAULT_AI_VIDEO_MODE: AiVideoMode = "key";
export const DEFAULT_AI_VIDEO_CAP_CENTS = 200;
/** Sentences besides the hook that get an AI clip in "key" mode. */
export const KEY_MOMENTS = 2;
const MAX_CLIP_S = 10;
const MAX_VIDEO_BYTES = 60 * 1024 * 1024;

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

export const aiVideoModeOf = (s: NewsShortsSettings | null | undefined): AiVideoMode => (s?.aiVideo && (AI_VIDEO_MODES as readonly string[]).includes(s.aiVideo) ? s.aiVideo : DEFAULT_AI_VIDEO_MODE);
export const aiVideoCapMicros = (s: NewsShortsSettings | null | undefined) => Math.max(0, Math.round((s?.aiVideoCapCents ?? DEFAULT_AI_VIDEO_CAP_CENTS) * 10_000));

/** Whole seconds to ask for: the shot's length, between 2 and 10 (a longer shot loops the clip). */
export const clipSeconds = (shotS: number) => Math.max(2, Math.min(MAX_CLIP_S, Math.ceil(shotS || 4)));
export const clipCostMicros = (seconds: number) => seconds * AI_VIDEO_MICROS_PER_S;

/** The prompt: cinematic, illustrative b-roll of the scene words only (never names), with nothing that reads as real news footage. */
export function aiVideoPrompt(scene: string): string {
  const s = scene.replace(/\s+/g, " ").trim().slice(0, 120);
  return `Cinematic vertical b-roll video of ${s}. Smooth slow camera movement, natural light, rich colour, shallow depth of field. Illustrative generic scene; no text, no captions, no logos, no watermarks, no recognisable real people, no news-broadcast look.`;
}

/** Which sentences get an AI clip first: all, or the hook plus the first sentences without a named subject (those get real photos). */
export function aiVideoFirst(mode: AiVideoMode, wants: { scene: string; subject?: string }[]): Set<number> {
  if (mode === "all") return new Set(wants.map((_, i) => i));
  if (mode !== "key" || !wants.length) return new Set();
  // Shots of one sentence share its scene: one clip per sentence, the hook first.
  const out = new Set<number>([0]);
  const scenes = new Set([wants[0]!.scene.trim().toLowerCase()]);
  for (let i = 1; i < wants.length && out.size < KEY_MOMENTS + 1; i++) {
    const sc = wants[i]!.scene.trim().toLowerCase();
    if (scenes.has(sc) || wants[i]!.subject?.trim()) continue;
    scenes.add(sc);
    out.add(i);
  }
  return out;
}

/** AI video spent today (UTC) by the organisation, in micro-dollars. */
export async function aiVideoSpentToday(db: Db, organizationId: number, now = new Date()): Promise<number> {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const [r] = await db
    .select({ micros: sql<number>`coalesce(sum(${aiUsage.costMicros}), 0)::bigint` })
    .from(aiUsage)
    .where(and(eq(aiUsage.organizationId, organizationId), eq(aiUsage.purpose, "media.ai_video"), gte(aiUsage.createdAt, day)));
  return Number(r?.micros ?? 0);
}

/** Why the latest clip failed, in plain words, when the latest request in the last two days failed; else null. */
export async function aiVideoProblem(db: Db, organizationId: number, now = new Date()): Promise<string | null> {
  const [r] = await db
    .select({ status: aiUsage.status, error: aiUsage.error })
    .from(aiUsage)
    .where(and(eq(aiUsage.organizationId, organizationId), eq(aiUsage.purpose, "media.ai_video"), gte(aiUsage.createdAt, new Date(now.getTime() - 2 * 86_400_000))))
    .orderBy(desc(aiUsage.createdAt), desc(aiUsage.id))
    .limit(1);
  if (!r || r.status === "ok") return null;
  return explainClipError(r.error ?? "");
}

/** A failed clip's error, said so the owner knows what to do. */
export function explainClipError(error: string): string {
  if (/\b402\b|credit|billing/i.test(error)) return "Cloudflare needs prepaid credits for AI video: add them in the Cloudflare dashboard under AI › AI Gateway › Credits. Until then Aura uses real footage.";
  if (/\b(401|403)\b/.test(error)) return "Cloudflare refused the token for AI video: create a new Workers AI token and save it above.";
  if (/\b429\b/.test(error)) return "Cloudflare is limiting AI video requests for now; Aura tries again with the next video.";
  return `The last AI clip failed (${error.slice(0, 120)}); Aura used real footage and tries again with the next video.`;
}

export type ClipResult = { ok: true; bytes: Uint8Array } | { ok: false; error: string };

/** One clip from the model: the answer carries a link to the MP4, which is downloaded (never hotlinked). */
export async function generateClip(keys: ImageGenKeys, prompt: string, seconds: number, opts: { fetcher?: Fetcher; signal?: AbortSignal; download?: (url: string) => Promise<Uint8Array> } = {}): Promise<ClipResult> {
  const fetcher = opts.fetcher ?? ((u: string, i?: RequestInit) => fetch(u, i));
  const timeout = AbortSignal.timeout(240_000);
  let res: Response;
  try {
    res = await fetcher(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(keys.account)}/ai/run`, {
      method: "POST",
      headers: { Authorization: `Bearer ${keys.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: AI_VIDEO_MODEL, input: { prompt, duration: seconds, resolution: "720p", aspect_ratio: "9:16", fps: 24, save_audio: false, prompt_upsampling: true, disable_safety_filter: false } }),
      signal: opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout,
    });
  } catch (e) {
    return { ok: false, error: `could not reach Cloudflare (${e instanceof Error ? e.message : "error"})` };
  }
  const text = await res.text();
  let j: { state?: string; result?: { video?: string; state?: string; result?: { video?: string } }; errors?: { message?: string }[] } = {};
  try {
    j = JSON.parse(text);
  } catch {
    // not JSON
  }
  if (!res.ok) return { ok: false, error: `Cloudflare answered ${res.status}: ${(j.errors?.[0]?.message ?? text).slice(0, 160)}` };
  const url = j.result?.video ?? j.result?.result?.video;
  if (!url || !/^https:\/\//.test(url)) return { ok: false, error: `no video in the answer (${(j.state ?? j.result?.state ?? "unknown state").slice(0, 40)})` };
  try {
    const bytes = opts.download ? await opts.download(url) : (await safeFetchBytes(url, { types: ["video/mp4", "application/octet-stream", "binary/octet-stream"], maxBytes: MAX_VIDEO_BYTES, timeoutMs: 120_000, signal: opts.signal })).bytes;
    return bytes.byteLength > 10_000 ? { ok: true, bytes } : { ok: false, error: "the clip was empty" };
  } catch (e) {
    return { ok: false, error: `download failed (${e instanceof Error ? e.message : "error"})` };
  }
}

/** Records a clip in AI usage (so it shows in AI spending and counts towards the daily cap). */
export async function recordClip(db: Db, input: { organizationId: number; productId?: number | null; seconds: number; ok: boolean; error?: string; latencyMs: number }): Promise<void> {
  await db.insert(aiUsage).values({
    organizationId: input.organizationId,
    productId: input.productId ?? null,
    agent: "content",
    providerKind: "cloudflare",
    model: AI_VIDEO_MODEL,
    purpose: "media.ai_video",
    status: input.ok ? "ok" : "error",
    // A refused or failed request is not charged; a delivered clip is, even if it is later left out.
    costMicros: input.ok ? clipCostMicros(input.seconds) : 0,
    latencyMs: input.latencyMs,
    error: input.error?.slice(0, 500) ?? null,
  });
}

/**
 * A clip maker for one video: checks the daily cap before every request, records every request, and stops asking
 * for the rest of the video after the service refuses twice (no billing, no access) so a video is never slowed down.
 */
export function aiClipMaker(db: Db, ctx: { organizationId: number; productId?: number | null; keys: ImageGenKeys; capMicros: number; signal?: AbortSignal; fetcher?: Fetcher; download?: (url: string) => Promise<Uint8Array>; notes?: string[] }) {
  let failures = 0;
  return async (scene: string, shotS: number): Promise<Uint8Array | null> => {
    if (failures >= 2) return null;
    const seconds = clipSeconds(shotS);
    const spent = await aiVideoSpentToday(db, ctx.organizationId);
    if (spent + clipCostMicros(seconds) > ctx.capMicros) {
      ctx.notes?.push(`AI video: today's limit of $${(ctx.capMicros / 1e6).toFixed(2)} is reached; real footage used`);
      failures = 2;
      return null;
    }
    const started = Date.now();
    const r = await generateClip(ctx.keys, aiVideoPrompt(scene), seconds, { fetcher: ctx.fetcher, signal: ctx.signal, download: ctx.download });
    await recordClip(db, { organizationId: ctx.organizationId, productId: ctx.productId, seconds, ok: r.ok, error: r.ok ? undefined : r.error, latencyMs: Date.now() - started });
    if (!r.ok) {
      failures++;
      ctx.notes?.push(`AI video: ${r.error}`);
      return null;
    }
    return r.bytes;
  };
}
