import { ffmpegBinary, runProcess } from "../creative/video";

/**
 * Measured checks on a finished video before it can be published: right size and length, sound present and at a
 * sensible loudness, no long silence, not mostly black. One decoding pass with FFmpeg's own detectors.
 */
export type QaFacts = { durationS: number | null; width: number | null; height: number | null; lufs: number | null; blackS: number; longestSilenceS: number };
export type QaReport = { ok: boolean; problems: string[]; facts: QaFacts };

export type QaExpect = { width: number; height: number; durationS: number; sound: boolean };

/** Reads FFmpeg's log from a pass with blackdetect, silencedetect and ebur128. */
export function parseQaLog(log: string): QaFacts {
  const d = log.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const durationS = d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : null;
  const size = log.match(/Stream #\d+:\d+[^\n]*Video:[^\n]*?\b(\d{2,5})x(\d{2,5})\b/);
  const blackS = [...log.matchAll(/black_duration:\s*(\d+(?:\.\d+)?)/g)].reduce((a, m) => a + Number(m[1]), 0);
  const longestSilenceS = [...log.matchAll(/silence_duration:\s*(\d+(?:\.\d+)?)/g)].reduce((a, m) => Math.max(a, Number(m[1])), 0);
  // ebur128 prints a running line per window, then a summary whose "I:" is the integrated loudness
  const summary = log.lastIndexOf("Summary:");
  const tail = summary >= 0 ? log.slice(summary) : "";
  const i = tail.match(/I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/);
  return { durationS, width: size ? Number(size[1]) : null, height: size ? Number(size[2]) : null, lufs: i ? Number(i[1]) : null, blackS, longestSilenceS };
}

/** Judges measured facts against what the video should be. */
export function judgeQa(f: QaFacts, want: QaExpect): QaReport {
  const problems: string[] = [];
  if (f.width !== want.width || f.height !== want.height) problems.push(`picture is ${f.width ?? "?"}x${f.height ?? "?"}, expected ${want.width}x${want.height}`);
  if (f.durationS === null || Math.abs(f.durationS - want.durationS) > Math.max(1, want.durationS * 0.05)) problems.push(`length is ${f.durationS?.toFixed(1) ?? "unknown"} s, expected about ${want.durationS.toFixed(1)} s`);
  if (f.durationS && f.blackS > f.durationS * 0.35) problems.push(`${Math.round((f.blackS / f.durationS) * 100)}% of the video is black`);
  if (want.sound) {
    if (f.lufs === null || f.lufs < -30) problems.push(f.lufs === null ? "no sound track" : `sound is almost silent (${f.lufs} LUFS)`);
    else if (f.lufs > -8) problems.push(`sound is far too loud (${f.lufs} LUFS)`);
    if (f.longestSilenceS > 3) problems.push(`${f.longestSilenceS.toFixed(1)} s of silence`);
  }
  return { ok: problems.length === 0, problems, facts: f };
}

/** Runs the checks on a file. A check that cannot run at all is reported as a problem (never passes silently). */
export async function checkVideo(file: string, want: QaExpect, timeoutMs = 120_000): Promise<QaReport> {
  const args = ["-hide_banner", "-nostats", "-nostdin", "-i", file, "-vf", "blackdetect=d=0.5:pix_th=0.06", ...(want.sound ? ["-af", "silencedetect=n=-50dB:d=1.5,ebur128=framelog=verbose"] : ["-an"]), "-f", "null", "-"];
  const r = await runProcess(ffmpegBinary(), args, timeoutMs);
  if (r.timedOut || r.code !== 0) {
    return { ok: false, problems: [r.timedOut ? "quality check timed out" : `quality check could not read the video: ${r.stderr.trim().split("\n").slice(-1)[0]?.slice(0, 160) ?? ""}`], facts: parseQaLog(r.stderr) };
  }
  return judgeQa(parseQaLog(r.stderr), want);
}
