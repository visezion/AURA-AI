import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataDir } from "../creative/storage";
import { DEFAULT_VOICE, VOICES } from "./voices";

/**
 * Free, local narration with Kokoro (82M parameters, Apache-2.0) through kokoro-js and onnxruntime on the CPU. The
 * model (about 90 MB) downloads once from Hugging Face into the data folder; nothing is sent to a paid service.
 * One synthesis runs at a time so the worker never holds two copies of the model's working memory.
 */
export const TTS_MODEL = "onnx-community/Kokoro-82M-v1.0-ONNX";
export { DEFAULT_VOICE, VOICES } from "./voices";
const SAMPLE_RATE = 24_000;
/** Pause between sentences, and the hook's extra beat before the story starts. */
const GAP_S = 0.22;
const HOOK_GAP_S = 0.35;

type Tts = { generate(text: string, opts: { voice: string; speed?: number }): Promise<{ audio: Float32Array; sampling_rate: number }> };

let loading: Promise<Tts> | null = null;
let queue: Promise<unknown> = Promise.resolve();

/** CPUs the container may use (cgroup v2 "cpu.max", e.g. "200000 100000" = 2), or null without a quota. */
export function cgroupCpus(read: (f: string) => string = (f) => fs.readFileSync(f, "utf8")): number | null {
  try {
    const [quota, period] = read("/sys/fs/cgroup/cpu.max").trim().split(/\s+/);
    if (!quota || quota === "max") return null;
    const n = Number(quota) / Number(period || 100000);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/**
 * onnxruntime threads: never more than the container's CPU quota. More threads than the quota allows makes synthesis
 * several times slower (they are throttled in turn), which is what a default of "all host cores" does in Docker.
 */
export function ttsThreads(): number {
  const env = Number(process.env.AURA_TTS_THREADS);
  if (Number.isInteger(env) && env > 0) return env;
  const host = os.availableParallelism?.() ?? os.cpus().length;
  const quota = cgroupCpus();
  return Math.max(1, Math.min(4, host, quota != null ? Math.floor(quota) || 1 : host));
}

/**
 * Loads a package at run time only. The specifier is a variable and marked ignored so the Next.js bundler (which
 * also compiles the job handlers for single-container setups) never tries to pack onnxruntime's native files.
 */
const runtimeImport = <T>(name: string): Promise<T> => import(/* webpackIgnore: true */ /* turbopackIgnore: true */ name) as Promise<T>;

type KokoroModule = { KokoroTTS: new (model: unknown, tokenizer: unknown) => unknown };
type HfModule = {
  env: { cacheDir: string; allowLocalModels: boolean };
  StyleTextToSpeech2Model: { from_pretrained(id: string, opts: unknown): Promise<unknown> };
  AutoTokenizer: { from_pretrained(id: string): Promise<unknown> };
};

async function load(): Promise<Tts> {
  const [{ KokoroTTS }, hf] = await Promise.all([runtimeImport<KokoroModule>("kokoro-js"), runtimeImport<HfModule>("@huggingface/transformers")]);
  hf.env.cacheDir = path.join(dataDir(), "models");
  hf.env.allowLocalModels = false;
  // fp16 weights: as fast as fp32 on a CPU with three quarters of the memory; q8 is several times slower there.
  const dtype = (process.env.AURA_TTS_DTYPE as "fp32" | "fp16" | "q8" | undefined) || "fp16";
  // Built by hand (not KokoroTTS.from_pretrained) to cap onnxruntime's threads at the container's CPU share.
  const [model, tokenizer] = await Promise.all([
    hf.StyleTextToSpeech2Model.from_pretrained(TTS_MODEL, { dtype, device: "cpu", session_options: { intraOpNumThreads: ttsThreads(), interOpNumThreads: 1 } }),
    hf.AutoTokenizer.from_pretrained(TTS_MODEL),
  ]);
  return new KokoroTTS(model, tokenizer) as Tts;
}

function engine(): Promise<Tts> {
  loading ??= load().catch((e: unknown) => {
    loading = null;
    throw e;
  });
  return loading;
}

/** True when kokoro-js can be loaded here (the Docker worker has it; a slim install may not). */
export async function ttsAvailable(): Promise<boolean> {
  try {
    await runtimeImport("kokoro-js");
    return true;
  } catch {
    return false;
  }
}

/** Cuts near-silence from both ends of a clip so sentence gaps stay even. */
export function trimSilence(pcm: Float32Array, threshold = 0.01, keepS = 0.04): Float32Array {
  let a = 0;
  let b = pcm.length - 1;
  while (a < b && Math.abs(pcm[a]!) < threshold) a++;
  while (b > a && Math.abs(pcm[b]!) < threshold) b--;
  const keep = Math.round(keepS * SAMPLE_RATE);
  return pcm.subarray(Math.max(0, a - keep), Math.min(pcm.length, b + keep + 1));
}

export type Narration = { wav: Uint8Array; durationS: number; segments: { start: number; end: number }[] };

/** Joins clips with pauses and returns 16-bit mono WAV plus where each clip starts and ends. */
export function joinClips(clips: Float32Array[], gaps: number[], sampleRate = SAMPLE_RATE): Narration {
  const lead = Math.round(0.15 * sampleRate);
  const tail = Math.round(0.6 * sampleRate);
  const gapN = gaps.map((g) => Math.round(g * sampleRate));
  const total = lead + clips.reduce((a, c) => a + c.length, 0) + gapN.slice(0, Math.max(0, clips.length - 1)).reduce((a, g) => a + g, 0) + tail;
  const pcm = new Float32Array(total);
  const segments: { start: number; end: number }[] = [];
  let pos = lead;
  clips.forEach((c, i) => {
    pcm.set(c, pos);
    segments.push({ start: pos / sampleRate, end: (pos + c.length) / sampleRate });
    pos += c.length + (i < clips.length - 1 ? (gapN[i] ?? 0) : 0);
  });
  return { wav: encodeWav(pcm, sampleRate), durationS: total / sampleRate, segments };
}

export function encodeWav(pcm: Float32Array, sampleRate: number): Uint8Array {
  const buf = Buffer.alloc(44 + pcm.length * 2);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + pcm.length * 2, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(pcm.length * 2, 40);
  for (let i = 0; i < pcm.length; i++) buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, pcm[i]!)) * 32767), 44 + i * 2);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/** Text as the voice should read it: no symbols it would spell out, no stray quotes. */
export function speakable(text: string): string {
  return text
    .replace(/[“”"]/g, "")
    .replace(/[‘’]/g, "'")
    .replace(/\s*[—–]\s*/g, ", ")
    .replace(/&/g, " and ")
    .replace(/%/g, " percent")
    .replace(/#/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Speaks each sentence (the first is the hook) and joins them. Calls queue so only one runs at a time. */
export function narrate(sentences: string[], voice = DEFAULT_VOICE, speed = 1.05): Promise<Narration> {
  const run = queue.then(async () => {
    const tts = await engine();
    const clips: Float32Array[] = [];
    for (const s of sentences) {
      const out = await tts.generate(speakable(s), { voice: (VOICES as readonly string[]).includes(voice) ? voice : DEFAULT_VOICE, speed });
      clips.push(trimSilence(out.audio));
    }
    return joinClips(clips, sentences.slice(1).map((_, i) => (i === 0 ? HOOK_GAP_S : GAP_S)));
  });
  queue = run.catch(() => {});
  return run;
}
