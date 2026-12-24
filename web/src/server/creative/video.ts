import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { orgDir } from "./storage";

export type VideoFormat = "16:9" | "9:16" | "1:1";
export const VIDEO_ASPECT = { "16:9": "video169", "9:16": "video916", "1:1": "video11" } as const;

const FADE_S = 0.6;
const FPS = 30;

export function ffmpegBinary(): string {
  return process.env.AURA_FFMPEG || "ffmpeg";
}

let cached: Promise<boolean> | null = null;
let cachedFor = "";

/** Detects ffmpeg once per process (`ffmpeg -version`). */
export function ffmpegAvailable(): Promise<boolean> {
  const bin = ffmpegBinary();
  if (!cached || cachedFor !== bin) {
    cachedFor = bin;
    cached = runProcess(bin, ["-version"], 8000).then((r) => r.code === 0 && /ffmpeg version/i.test(r.stdout));
  }
  return cached;
}
export function resetFfmpegCache(): void {
  cached = null;
}

export type ProcessResult = { code: number | null; stdout: string; stderr: string; timedOut: boolean };

/** spawn with an args array (never a shell string), a timeout and capped output. */
export function runProcess(bin: string, args: string[], timeoutMs: number): Promise<ProcessResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let child;
    try {
      child = spawn(bin, args, { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      resolve({ code: null, stdout: "", stderr: (e as Error).message, timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (d: Buffer) => (stdout = (stdout + d.toString()).slice(-20_000)));
    child.stderr.on("data", (d: Buffer) => (stderr = (stderr + d.toString()).slice(-20_000)));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr || e.message, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

/** Per-slide timing: every slide shows for `slideS` seconds including the crossfade into the next. */
export function planTiming(captions: string[]): { slideS: number; step: number; totalS: number; cues: { start: number; end: number; text: string }[] } {
  const n = captions.length;
  const avgChars = captions.reduce((a, c) => a + c.length, 0) / Math.max(1, n);
  let slideS = Math.min(8, Math.max(4.5, 3 + avgChars * 0.06));
  const total = (s: number) => n * s - (n - 1) * FADE_S;
  if (total(slideS) < 15) slideS = (15 + (n - 1) * FADE_S) / n;
  if (total(slideS) > 40) slideS = (40 + (n - 1) * FADE_S) / n;
  const step = slideS - FADE_S;
  const totalS = total(slideS);
  const cues = captions.map((text, i) => ({ start: i * step, end: i === n - 1 ? totalS : (i + 1) * step, text }));
  return { slideS: round(slideS), step: round(step), totalS: round(totalS), cues };
}
const round = (n: number) => Math.round(n * 1000) / 1000;

/** ffmpeg arguments for a crossfaded slideshow of PNG frames (H.264, yuv420p, silent). */
export function buildFfmpegArgs(frames: string[], outFile: string, timing: { slideS: number; step: number }): string[] {
  const n = frames.length;
  if (n < 2) throw new Error("A video needs at least two slides");
  const args = ["-y", "-hide_banner", "-loglevel", "error", "-nostdin"];
  for (const f of frames) args.push("-loop", "1", "-framerate", String(FPS), "-t", String(timing.slideS), "-i", f);
  const parts: string[] = [];
  let prev = "[0:v]";
  for (let i = 1; i < n; i++) {
    const out = i === n - 1 ? "[vx]" : `[v${i}]`;
    parts.push(`${prev}[${i}:v]xfade=transition=fade:duration=${FADE_S}:offset=${round(i * timing.step)}${out}`);
    prev = out;
  }
  parts.push(`[vx]format=yuv420p[vout]`);
  args.push(
    "-filter_complex", parts.join(";"),
    "-map", "[vout]",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
    "-pix_fmt", "yuv420p", "-r", String(FPS), "-movflags", "+faststart", "-an",
    outFile,
  );
  return args;
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
function stamp(sec: number, sep: "," | "."): string {
  const ms = Math.round(sec * 1000);
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor((ms % 3_600_000) / 60_000))}:${pad(Math.floor((ms % 60_000) / 1000))}${sep}${pad(ms % 1000, 3)}`;
}
const cleanCue = (t: string) => t.replace(/-->/g, "->").replace(/[\r\n]+/g, " ").replace(/[<>&]/g, (c) => (c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&amp;")).trim();

export function toSrt(cues: { start: number; end: number; text: string }[]): string {
  return cues.map((c, i) => `${i + 1}\n${stamp(c.start, ",")} --> ${stamp(c.end, ",")}\n${cleanCue(c.text)}\n`).join("\n");
}
export function toVtt(cues: { start: number; end: number; text: string }[]): string {
  return `WEBVTT\n\n${cues.map((c) => `${stamp(c.start, ".")} --> ${stamp(c.end, ".")}\n${cleanCue(c.text)}\n`).join("\n")}`;
}

export type RenderResult = { ok: true; bytes: Uint8Array; durationMs: number } | { ok: false; error: string };

/** Renders PNG frames to an MP4 inside a temp dir under the org's storage, then removes the dir. */
export async function renderSlideshow(organizationId: number, frames: Uint8Array[], timing: ReturnType<typeof planTiming>, timeoutMs = 180_000): Promise<RenderResult> {
  if (!(await ffmpegAvailable())) return { ok: false, error: "FFmpeg not available on this server, so no video was created. Install ffmpeg or use the Docker image that includes it." };
  const dir = path.join(orgDir(organizationId), `tmp-${randomBytes(8).toString("hex")}`);
  await fs.mkdir(dir, { recursive: true });
  try {
    const files: string[] = [];
    for (let i = 0; i < frames.length; i++) {
      const f = path.join(dir, `slide-${i}.png`);
      await fs.writeFile(f, frames[i]!);
      files.push(f);
    }
    const out = path.join(dir, "out.mp4");
    const r = await runProcess(ffmpegBinary(), buildFfmpegArgs(files, out, timing), timeoutMs);
    if (r.timedOut) return { ok: false, error: "FFmpeg timed out while rendering the video." };
    if (r.code !== 0) return { ok: false, error: `FFmpeg failed: ${r.stderr.trim().split("\n").slice(-3).join(" ").slice(0, 300)}` };
    const bytes = new Uint8Array(await fs.readFile(out));
    if (bytes.byteLength < 1000) return { ok: false, error: "FFmpeg produced an empty file." };
    return { ok: true, bytes, durationMs: Math.round(timing.totalS * 1000) };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
