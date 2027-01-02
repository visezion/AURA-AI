import fs from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db";
import { runAsSystem } from "@/db/tenant";
import { jobs, type Organization } from "@/db/schema";
import { dataDir, sha256Of } from "../creative/storage";
import { enqueue } from "../jobs/queue";
import { DEFAULT_VOICE, VOICES } from "../shorts/voices";

/**
 * Talk reads the CMO's answers aloud with Kokoro, the same free, open-source voice the News Shorts use (the one chosen
 * in Settings › News Shorts), so the organisation has one recognisable voice. The browser's own voice is never used.
 *
 * Kokoro runs in the worker (its onnxruntime has no build for the web image), so the web server queues a "talk.speak"
 * job and waits for it; the worker writes a WAV into the data folder both share, and the web server streams it back.
 * Clips are cached by voice and text for a day, so "Read aloud" on the same answer plays at once.
 */

export const TALK_SPEECH_MAX = 600;
const KEEP_MS = 24 * 60 * 60 * 1000;
const KEY_RE = /^[a-f0-9]{64}$/;

export const SpeakPayload = z.object({
  organizationId: z.number().int().positive(),
  text: z.string().trim().min(1).max(TALK_SPEECH_MAX),
  voice: z.string().max(40),
});
export type SpeakInput = z.infer<typeof SpeakPayload>;

/** The organisation's voice: the News Shorts voice when one is set, otherwise the default. */
export function talkVoiceOf(org: Pick<Organization, "newsShorts">): string {
  const v = (org.newsShorts as { voice?: string } | null)?.voice;
  return v && (VOICES as readonly string[]).includes(v) ? v : DEFAULT_VOICE;
}

export const speechKey = (text: string, voice: string): string => sha256Of(`${voice}\n${text}`);

function speechDir(organizationId: number): string {
  if (!Number.isSafeInteger(organizationId) || organizationId <= 0) throw new Error("Invalid organization id");
  return path.join(dataDir(), "voice", String(organizationId));
}

export function speechPath(organizationId: number, key: string): string {
  if (!KEY_RE.test(key)) throw new Error("Invalid speech key");
  return path.join(speechDir(organizationId), `${key}.wav`);
}

/** The cached clip, or null when it has not been made (or is older than a day). */
export async function cachedSpeech(organizationId: number, text: string, voice: string, now = Date.now()): Promise<Buffer | null> {
  const file = speechPath(organizationId, speechKey(text, voice));
  try {
    const st = await fs.stat(file);
    if (now - st.mtimeMs > KEEP_MS) return null;
    return await fs.readFile(file);
  } catch {
    return null;
  }
}

/** Sentences for the voice, so it pauses between them the way a person would. */
export function sentencesOf(text: string): string[] {
  const parts = text.match(/[^.!?]+[.!?]*/g) ?? [];
  const out = parts.map((s) => s.trim()).filter((s) => /[\p{L}\p{N}]/u.test(s));
  return out.length ? out : [text.trim()];
}

type Say = (sentences: string[], voice: string, speed?: number) => Promise<{ wav: Uint8Array; durationS: number }>;

/** The worker side: makes the clip (unless it is cached), stores it, and drops clips older than a day. */
export async function speakForTalk(input: SpeakInput, say?: Say): Promise<{ key: string; durationS: number | null; cached: boolean }> {
  const key = speechKey(input.text, input.voice);
  const file = speechPath(input.organizationId, key);
  if (await cachedSpeech(input.organizationId, input.text, input.voice)) return { key, durationS: null, cached: true };
  const speak: Say = say ?? (await import("../shorts/tts")).narrate;
  const out = await speak(sentencesOf(input.text), input.voice, 1.0);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, out.wav);
  await fs.rename(tmp, file);
  await prune(path.dirname(file));
  return { key, durationS: Math.round(out.durationS * 10) / 10, cached: false };
}

async function prune(dir: string, now = Date.now()): Promise<void> {
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  for (const n of names) {
    const f = path.join(dir, n);
    const st = await fs.stat(f).catch(() => null);
    if (st && now - st.mtimeMs > KEEP_MS) await fs.rm(f, { force: true }).catch(() => {});
  }
}

export type SpeechResult = { ok: true; wav: Buffer } | { ok: false; status: number; message: string };

/**
 * The web side: returns the clip, asking the worker to make it first when needed. The job carries no organisation, so
 * Emergency stop (which halts the organisation's marketing work) does not silence the CMO's answers; such a job is
 * visible only in system context (row-level security), so it is queued and watched there. The caller has already
 * checked the session; the job holds nothing but the text to read and the organisation's folder for the clip.
 */
export async function requestSpeech(
  db: Db,
  input: SpeakInput,
  opts: { signal?: AbortSignal; timeoutMs?: number; pollMs?: number } = {},
): Promise<SpeechResult> {
  const hit = await cachedSpeech(input.organizationId, input.text, input.voice);
  if (hit) return { ok: true, wav: hit };
  const id = await runAsSystem(async () => await enqueue(db, "talk.speak", input, { priority: 20, maxAttempts: 1, timeoutSeconds: 180 }));
  if (id == null) return { ok: false, status: 500, message: "The voice could not be started." };
  const deadline = Date.now() + (opts.timeoutMs ?? 90_000);
  const pollMs = opts.pollMs ?? 250;
  while (Date.now() < deadline) {
    if (opts.signal?.aborted) return { ok: false, status: 499, message: "Stopped." };
    const [j] = await runAsSystem(async () => await db.select({ status: jobs.status, lastError: jobs.lastError }).from(jobs).where(eq(jobs.id, id)));
    if (j?.status === "succeeded") {
      const wav = await cachedSpeech(input.organizationId, input.text, input.voice);
      return wav ? { ok: true, wav } : { ok: false, status: 500, message: "The voice clip went missing. Try again." };
    }
    if (!j || j.status === "failed" || j.status === "dead" || j.status === "cancelled") {
      const why = j?.lastError ?? "";
      console.error(`[talk] voice job ${id} ${j?.status ?? "missing"}: ${why.slice(0, 300)}`);
      return {
        ok: false,
        status: 503,
        message: /kokoro|Cannot find (module|package)/i.test(why) ? "The Kokoro voice is not installed on this server (it comes with the Docker worker)." : "The Kokoro voice could not read this answer. Try again.",
      };
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return { ok: false, status: 504, message: "The Kokoro voice is busy (probably making a video). Try again in a minute." };
}
