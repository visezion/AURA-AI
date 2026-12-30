import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { orgDir } from "../creative/storage";
import { ffmpegAvailable, ffmpegBinary, runProcess } from "../creative/video";
import { renderNewsFrame, type NewsFrame } from "./frames";
import { captionChunks, timeChunks, type NewsScript } from "./script";

/** Seconds the closing card stays on screen after the last sentence. */
export const OUTRO_S = 1.6;

export type TimelineFrame = Omit<NewsFrame, "kit" | "category" | "channelName" | "dateLabel" | "outlets" | "progress"> & { start: number; end: number };

/**
 * Frames for the whole video from the narration timing: the hook card while the hook is spoken, then one card per
 * sentence whose caption changes every few words in step with the voice, then a short closing card.
 */
export function buildNewsTimeline(script: NewsScript, segments: { start: number; end: number }[], totalS: number): TimelineFrame[] {
  const sentences = [script.hook, ...script.lines.map((l) => l.say)];
  if (segments.length !== sentences.length) throw new Error("Narration and script do not line up");
  const out: TimelineFrame[] = [];
  const steps = script.lines.length;
  sentences.forEach((text, i) => {
    const seg = segments[i]!;
    // Each card holds from its sentence's start (0 for the first) until the next sentence starts.
    const from = i === 0 ? 0 : seg.start;
    const to = i < sentences.length - 1 ? segments[i + 1]!.start : seg.end + 0.25;
    const chunks = timeChunks(captionChunks(text), from, to);
    for (const c of chunks) {
      out.push(
        i === 0
          ? { kind: "hook", headline: script.title, caption: c.text, step: 0, steps, start: c.start, end: c.end }
          : { kind: "line", headline: script.lines[i - 1]!.screen, caption: c.text, step: i, steps, start: c.start, end: c.end },
      );
    }
  });
  const last = out[out.length - 1]!;
  out.push({ kind: "outro", headline: script.title, caption: "", step: steps, steps, start: last.end, end: Math.max(totalS, last.end + 0.5) });
  return out;
}

/** ffmpeg concat-demuxer list: each still with its duration (the last one repeated, as the demuxer requires). */
export function concatList(files: string[], durations: number[]): string {
  const esc = (f: string) => f.replace(/\\/g, "/").replace(/'/g, "'\\''");
  const lines = files.map((f, i) => `file '${esc(f)}'\nduration ${Math.max(0.04, durations[i]!).toFixed(3)}`);
  return `ffconcat version 1.0\n${lines.join("\n")}\nfile '${esc(files[files.length - 1]!)}'\n`;
}

/** H.264 + AAC, 30 fps, loudness-normalised narration, ready for YouTube Shorts. */
export function buildNewsArgs(listFile: string, wavFile: string, outFile: string): string[] {
  return [
    "-y", "-hide_banner", "-loglevel", "error", "-nostdin",
    "-f", "concat", "-safe", "0", "-i", listFile,
    "-i", wavFile,
    "-map", "0:v", "-map", "1:a",
    "-vf", "fps=30,format=yuv420p",
    // Silence after the voice so the closing card plays in full (-shortest then ends with the pictures).
    "-af", "loudnorm=I=-15:TP=-1.5:LRA=11,apad=pad_dur=3",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-tune", "stillimage",
    "-c:a", "aac", "-b:a", "160k", "-ar", "48000",
    "-shortest", "-movflags", "+faststart",
    outFile,
  ];
}

export type NewsRender = { ok: true; bytes: Uint8Array; durationMs: number; frames: number } | { ok: false; error: string };

/** Draws the frames (identical ones once), writes the narration and muxes the MP4 in a temp folder that is removed after. */
export async function renderNewsShort(
  organizationId: number,
  timeline: TimelineFrame[],
  common: Pick<NewsFrame, "category" | "channelName" | "dateLabel" | "outlets" | "kit">,
  wav: Uint8Array,
  totalS: number,
  timeoutMs = 300_000,
): Promise<NewsRender> {
  if (!(await ffmpegAvailable())) return { ok: false, error: "FFmpeg not available on this server." };
  const dir = path.join(orgDir(organizationId), `tmp-news-${randomBytes(8).toString("hex")}`);
  await fs.mkdir(dir, { recursive: true });
  try {
    const drawn = new Map<string, string>();
    const files: string[] = [];
    for (const f of timeline) {
      // The progress bar moves in steps of 5% so neighbouring frames can share one image.
      const progress = Math.round((f.end / Math.max(0.1, totalS)) * 20) / 20;
      const key = JSON.stringify([f.kind, f.headline, f.caption, f.step, progress]);
      let file = drawn.get(key);
      if (!file) {
        file = path.join(dir, `f${drawn.size}.png`);
        await fs.writeFile(file, await renderNewsFrame({ ...common, ...f, progress }));
        drawn.set(key, file);
      }
      files.push(file);
    }
    const list = path.join(dir, "list.txt");
    await fs.writeFile(list, concatList(files, timeline.map((f) => f.end - f.start)));
    const wavFile = path.join(dir, "voice.wav");
    await fs.writeFile(wavFile, wav);
    const out = path.join(dir, "out.mp4");
    const r = await runProcess(ffmpegBinary(), buildNewsArgs(list, wavFile, out), timeoutMs);
    if (r.timedOut) return { ok: false, error: "FFmpeg timed out while rendering the news video." };
    if (r.code !== 0) return { ok: false, error: `FFmpeg failed: ${r.stderr.trim().split("\n").slice(-3).join(" ").slice(0, 300)}` };
    const bytes = new Uint8Array(await fs.readFile(out));
    if (bytes.byteLength < 10_000) return { ok: false, error: "FFmpeg produced an empty file." };
    return { ok: true, bytes, durationMs: Math.round(totalS * 1000), frames: drawn.size };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
