import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { orgDir } from "../creative/storage";
import { ffmpegAvailable, ffmpegBinary, runProcess } from "../creative/video";
import { gatherFootage, footageCredits, type FootageKeys, type FootagePlan, type Shot, type ShotWant } from "./footage";
import { NEWS_H, NEWS_W, renderNewsBackdrop, renderNewsFrame, renderNewsOverlay, renderNewsShade, type NewsFrame } from "./frames";
import { captionChunks, timeChunks, type NewsScript } from "./script";
import { decodeWav, encodeWav, mixSoundtrack, moodFor } from "../media/soundtrack";
import { CRAFT, VIDEO_STYLES, seedFor, type VideoStyle } from "../media/video-craft";
import { checkVideo, type QaFacts } from "../media/qa";
import { grabFrame } from "../media/look";
import { DEFAULT_MOVES, type Cut, type Direction, type Move } from "./director";
import { graphicTimeline, renderGraphicFrame, type Graphic } from "./graphics";
import { PASS_SCORE, overallScore, type ReviewFrame, type ReviewScores, type VideoReviewer } from "./review";

/** Seconds the closing card stays on screen after the last sentence. */
export const OUTRO_S = 1.6;

export type TimelineFrame = Omit<NewsFrame, "kit" | "category" | "channelName" | "dateLabel" | "outlets" | "progress"> & { start: number; end: number };

/**
 * Frames for the whole video from the narration timing: the hook card while the hook is spoken, then one card per
 * sentence whose caption changes every few words in step with the voice, then a short closing card.
 */
export function buildNewsTimeline(script: NewsScript, segments: { start: number; end: number }[], totalS: number, opts: { pop?: boolean } = {}): TimelineFrame[] {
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
      // One frame per word, so the word being spoken lights up (karaoke captions hold viewers better than blocks of text).
      for (const w of wordTimes(c.text, c.start, c.end)) {
        const base: Omit<TimelineFrame, "start" | "end"> =
          i === 0
            ? { kind: "hook", headline: script.title, caption: c.text, word: w.word, step: 0, steps }
            : { kind: "line", headline: script.lines[i - 1]!.screen, caption: c.text, word: w.word, step: i, steps };
        // A new caption pops in over its first frames (and the title scales in at the very start), then holds.
        const intro = out.length === 0;
        const pops = opts.pop !== false && w.word === 0 && w.end - w.start > POP.length / 30 + 0.08 ? POP : [];
        let t = w.start;
        for (const pop of pops) {
          out.push({ ...base, pop, ...(intro ? { intro: true } : {}), start: rnd(t), end: rnd(t + 1 / 30) });
          t += 1 / 30;
        }
        out.push({ ...base, start: pops.length ? rnd(t) : w.start, end: w.end });
      }
    }
  });
  const last = out[out.length - 1]!;
  out.push({ kind: "outro", headline: script.title, caption: "", step: steps, steps, start: last.end, end: Math.max(totalS, last.end + 0.5) });
  return out;
}

/** Animation steps (0..1, eased) for a caption popping in, one video frame each. */
const POP = [0.35, 0.7, 0.92];

/** When each word of a caption is spoken, by its length (the voice gives no word timings). */
export function wordTimes(caption: string, start: number, end: number): { word: number; start: number; end: number }[] {
  const words = caption.split(" ").filter(Boolean);
  const weight = (w: string) => Math.max(3, w.replace(/[^\p{L}\p{N}]/gu, "").length + 1);
  const total = words.reduce((a, w) => a + weight(w), 0) || 1;
  let t = start;
  return words.map((w, i) => {
    const d = ((end - start) * weight(w)) / total;
    const r = { word: i, start: rnd(t), end: rnd(i === words.length - 1 ? end : t + d) };
    t += d;
    return r;
  });
}
const rnd = (n: number) => Math.round(n * 1000) / 1000;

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
    "-af", `loudnorm=I=${CRAFT.lufs}:TP=${CRAFT.truePeak}:LRA=11,apad=pad_dur=3`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-tune", "stillimage",
    "-c:a", "aac", "-b:a", "160k", "-ar", "48000",
    "-shortest", "-movflags", "+faststart",
    outFile,
  ];
}

/** What the final review found: scores before and after the redo, its notes and how many shots were redone. */
export type RenderReview = { checked: boolean; scores?: ReviewScores; before?: ReviewScores; notes: string[]; redone: number };
export type NewsRender =
  | { ok: true; bytes: Uint8Array; durationMs: number; frames: number; credits?: string[]; shots?: number; note?: string; qa?: QaFacts; aiStill?: boolean; graphics?: number; review?: RenderReview }
  /** `refused`: the final review judged the video too weak to publish (no plainer version is made instead). */
  | { ok: false; error: string; refused?: boolean };

/** One scene per sentence: from its start (0 for the hook) until the next sentence starts; the last runs to the end. */
export function sceneSpans(segments: { start: number; end: number }[], totalS: number): { start: number; end: number }[] {
  return segments.map((seg, i) => ({ start: i === 0 ? 0 : seg.start, end: i < segments.length - 1 ? segments[i + 1]!.start : totalS }));
}

/** One shot on screen: its time, what to look for, and which spoken sentence it belongs to. */
export type ScenePiece = { start: number; end: number; want: ShotWant; sentence: number };

/**
 * Splits each sentence's scene into shots no longer than `maxS` (up to three), so the picture changes every few
 * seconds. The first shot of a sentence looks for its subject; the others for more footage of its scene.
 */
export function splitScenes(spans: { start: number; end: number }[], wants: ShotWant[], maxS: number = CRAFT.maxShotS, opts: { pace?: number[]; graphicAt?: Set<number> } = {}): ScenePiece[] {
  const out: ScenePiece[] = [];
  spans.forEach((sp, i) => {
    const want = wants[i]!;
    const span = sp.end - sp.start;
    let n = Math.min(3, Math.max(1, Math.ceil(span / maxS - 0.15)));
    // The director's pace: 1 to 3 shots, none shorter than 1.5 s and none held much longer than the style allows.
    const pace = opts.pace?.[i];
    if (pace) n = Math.min(3, Math.max(pace, Math.ceil(span / (maxS * 1.8))), Math.max(1, Math.floor(span / 1.5)));
    // A graphic (the sentence's first shot) needs at least 2.2 s to be read.
    if (opts.graphicAt?.has(i)) while (n > 1 && span / n < 2.2) n--;
    const len = (sp.end - sp.start) / n;
    for (let k = 0; k < n; k++) {
      const start = rnd(sp.start + k * len);
      const end = k === n - 1 ? sp.end : rnd(sp.start + (k + 1) * len);
      out.push({ start, end, want: k === 0 ? { ...want, seconds: end - start } : { scene: want.scene, seconds: end - start, ...(want.say ? { say: want.say } : {}) }, sentence: i });
    }
  });
  return out;
}

/**
 * Drops shots that found no picture when another shot of the same sentence did (it stretches over the gap), so a
 * sentence only falls back to the colour background when nothing at all was found for it.
 */
export function mergeEmpty(pieces: ScenePiece[], shots: (Shot | null)[]): { pieces: ScenePiece[]; shots: (Shot | null)[] } {
  const outP: ScenePiece[] = [];
  const outS: (Shot | null)[] = [];
  let i = 0;
  while (i < pieces.length) {
    let j = i;
    while (j < pieces.length && pieces[j]!.sentence === pieces[i]!.sentence) j++;
    const group = pieces.slice(i, j).map((p, k) => ({ p, s: shots[i + k] ?? null }));
    const found = group.filter((g) => g.s);
    if (!found.length) {
      outP.push({ ...group[0]!.p, end: group[group.length - 1]!.p.end });
      outS.push(null);
    } else {
      found.forEach((g, k) => {
        const start = k === 0 ? group[0]!.p.start : g.p.start;
        const next = found[k + 1];
        outP.push({ ...g.p, start, end: next ? next.p.start : group[group.length - 1]!.p.end });
        outS.push(g.s);
      });
    }
    i = j;
  }
  return { pieces: outP, shots: outS };
}

/**
 * A moment with no picture of its own borrows the nearest one found (the one before, else the one after), shown from
 * a different point and with a different move, instead of a flat colour.
 */
export function fillGaps(pieces: { start: number; end: number }[], shots: (Shot | null)[]): (Shot | null)[] {
  return shots.map((s, i) => {
    if (s) return s;
    let j = -1;
    for (let d = 1; d < shots.length && j < 0; d++) {
      if (shots[i - d] && !shots[i - d]!.graphic) j = i - d;
      else if (shots[i + d] && !shots[i + d]!.graphic) j = i + d;
    }
    if (j < 0) return null;
    const src = shots[j]!;
    const used = pieces[j]!.end - pieces[j]!.start;
    return src.kind === "video" && src.duration ? { ...src, skip: Math.round((used % src.duration) * 100) / 100 } : { ...src };
  });
}

/**
 * Every scene leaves with the same picture format and colour tags (limited range, BT.709, left chroma). When they
 * differ, ffmpeg rebuilds its filters where the scenes meet and the text layer drawn over them is lost.
 */
const SAME = "scale=out_range=tv:out_color_matrix=bt709,format=yuv420p,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709";
const ENCODE = [
  "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p", "-r", "30",
  "-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-chroma_sample_location", "left",
];
const HEAD = ["-y", "-hide_banner", "-loglevel", "error", "-nostdin"];
/** How the director wants one shot: its camera move, how the cut into it lands, and darker when captions were hard to read. */
export type SceneDirection = { move?: Move; cut?: Cut; dark?: boolean };
/** Punch-in strength: the style's, or with a director's cut only when the cut is a punch. */
const punchOf = (st: VideoStyle, d?: SceneDirection) => (d?.cut ? (d.cut === "punch" ? Math.max(st.punch, 0.06) : 0) : st.punch);
/** Zoom factor for the first quarter second of a shot: starts zoomed in by the punch and settles (1 for none). */
const punch = (st: VideoStyle, d?: SceneDirection) => {
  const p = punchOf(st, d);
  return p > 0 ? `1+${p}*max(0,1-on/8)` : "1";
};
/** The style's colour and a soft vignette; a white flash or a dip from black on the cut (the director's, else the style's rhythm). */
const look = (index: number, st: VideoStyle, d?: SceneDirection) => {
  const flash = d?.cut ? d.cut === "flash" : st.flashEvery > 0 && index > 0 && index % st.flashEvery === 0;
  return (
    `eq=contrast=${st.contrast}:saturation=${st.saturation}${d?.dark ? ":brightness=-0.1" : ""},vignette=angle=PI/5,` +
    (flash ? "fade=t=in:st=0:d=0.16:color=white," : "") +
    (d?.cut === "dip" ? "fade=t=in:st=0:d=0.22:color=black," : "")
  );
};
export { DEFAULT_MOVES };

/**
 * ffmpeg arguments for one scene, exactly `seconds` long at 1080x1920 and 30 fps without sound:
 * - a video clip fills the frame (cropped to vertical), skipping its first moments when it is long enough and
 *   looping when it is too short;
 * - a photo moves slowly (zoom in, pan, zoom out, in turn); a landscape photo sits over a blurred copy of itself
 *   instead of being cropped to a sliver.
 */
export function sceneArgs(shot: Pick<Shot, "kind" | "file" | "duration" | "landscape" | "skip">, seconds: number, out: string, index: number, style: VideoStyle = VIDEO_STYLES.energetic, dir?: SceneDirection): string[] {
  const t = Math.max(0.2, seconds);
  if (shot.kind === "video") {
    const d = shot.duration ?? 0;
    const offset = shot.skip !== undefined ? shot.skip : d > t + 2 ? Math.min(1.5, (d - t) / 3) : 0;
    const n = Math.max(1, Math.round(t * 30));
    // a punch-in on the cut, then the move: by default a slow push towards the middle
    const pz = punch(style, dir);
    const mv = dir?.move ?? "push_in";
    const f = `on/${n}`;
    const vz =
      mv === "pull_out" ? { z: `${pz}+${style.push}*(1-${f})`, x: "iw/2-(iw/zoom/2)", y: "ih/2-(ih/zoom/2)" } :
      mv === "hold" ? { z: `${pz}+0.01*${f}`, x: "iw/2-(iw/zoom/2)", y: "ih/2-(ih/zoom/2)" } :
      mv === "pan_left" ? { z: `(${pz})*1.1`, x: `(iw-iw/zoom)*(1-${f})`, y: "ih/2-(ih/zoom/2)" } :
      mv === "pan_right" ? { z: `(${pz})*1.1`, x: `(iw-iw/zoom)*${f}`, y: "ih/2-(ih/zoom/2)" } :
      mv === "tilt_up" ? { z: `(${pz})*1.1`, x: "iw/2-(iw/zoom/2)", y: `(ih-ih/zoom)*(1-${f})` } :
      mv === "tilt_down" ? { z: `(${pz})*1.1`, x: "iw/2-(iw/zoom/2)", y: `(ih-ih/zoom)*${f}` } :
      { z: `${pz}+${style.push}*${f}`, x: "iw/2-(iw/zoom/2)", y: "ih/2-(ih/zoom/2)" };
    const zoom = `zoompan=z='${vz.z}':x='${vz.x}':y='${vz.y}':d=1:s=${NEWS_W}x${NEWS_H}:fps=30`;
    return [
      ...HEAD,
      "-stream_loop", "-1",
      ...(offset > 0 ? ["-ss", offset.toFixed(2)] : []),
      "-i", shot.file,
      "-t", t.toFixed(3), "-an",
      "-vf", `scale=${NEWS_W}:${NEWS_H}:force_original_aspect_ratio=increase,crop=${NEWS_W}:${NEWS_H},setsar=1,fps=30,${zoom},${look(index, style, dir)}${SAME}`,
      ...ENCODE,
      out,
    ];
  }
  const n = Math.max(1, Math.round(t * 30));
  const W = Math.round(NEWS_W * 1.5);
  const H = Math.round(NEWS_H * 1.5);
  // eased moves (smoothstep): they start and end gently instead of at a constant speed
  const e = `(on/${n})*(on/${n})*(3-2*on/${n})`;
  const cx = "(iw-iw/zoom)/2";
  const cy = "(ih-ih/zoom)/2";
  const moves: Record<Move, { z: string; x: string; y: string }> = {
    push_in: { z: `1+0.12*${e}`, x: cx, y: cy },
    pan_right: { z: "1.1", x: `(iw-iw/zoom)*${e}`, y: cy },
    pull_out: { z: `1.12-0.12*${e}`, x: cx, y: cy },
    tilt_up: { z: "1.1", x: cx, y: `(ih-ih/zoom)*(1-${e})` },
    pan_left: { z: "1.1", x: `(iw-iw/zoom)*(1-${e})`, y: cy },
    tilt_down: { z: "1.1", x: cx, y: `(ih-ih/zoom)*${e}` },
    hold: { z: `1.03+0.02*${e}`, x: cx, y: cy },
  };
  const m = moves[dir?.move ?? DEFAULT_MOVES[index % DEFAULT_MOVES.length]!];
  const zoom = `zoompan=z='(${m.z})*(${punch(style, dir)})':x='${m.x}':y='${m.y}':d=${n}:s=${NEWS_W}x${NEWS_H}:fps=30,setsar=1,${look(index, style, dir)}${SAME}`;
  const fill = `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`;
  const graph = shot.landscape
    ? `[0:v]split[a][b];[a]${fill},boxblur=40:4,eq=brightness=-0.08[bg];[b]scale=${W}:-2[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2-${Math.round(H * 0.12)},${zoom}[v]`
    : `[0:v]${fill},${zoom}[v]`;
  return [...HEAD, "-i", shot.file, "-filter_complex", graph, "-map", "[v]", "-frames:v", String(n), ...ENCODE, out];
}

/** Joins the scenes, lays the text frames over them and adds the narration. */
export function buildFootageArgs(sceneList: string, overlayList: string, wavFile: string, outFile: string, totalS: number, shadeFile?: string, fadeOut = true): string[] {
  const shade = shadeFile ? "[b][s]overlay=0:0:format=auto[bs];[bs]" : "[b]";
  return [
    ...HEAD,
    // No filter rebuild where scenes or text frames meet (it would drop the text layer); the scenes already match.
    "-reinit_filter", "0", "-f", "concat", "-safe", "0", "-i", sceneList,
    "-reinit_filter", "0", "-f", "concat", "-safe", "0", "-i", overlayList,
    "-i", wavFile,
    ...(shadeFile ? ["-loop", "1", "-framerate", "30", "-i", shadeFile] : []),
    // shade under the text, then the text; the picture fades to black over the last half second (unless the style loops)
    "-filter_complex",
    `[1:v]fps=30,format=rgba[o];[0:v]format=yuv420p[b];${shadeFile ? "[3:v]format=rgba[s];" : ""}${shade}[o]overlay=0:0:format=auto,format=yuv420p${fadeOut ? `,fade=t=out:st=${Math.max(0, totalS - 0.5).toFixed(2)}:d=0.5` : ""}[v]`,
    "-map", "[v]", "-map", "2:a",
    "-af", `loudnorm=I=${CRAFT.lufs}:TP=${CRAFT.truePeak}:LRA=11,apad=pad_dur=3`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "21",
    "-c:a", "aac", "-b:a", "160k", "-ar", "48000",
    "-t", totalS.toFixed(3), "-movflags", "+faststart",
    outFile,
  ];
}

export type FootageRequest = {
  wants: ShotWant[];
  segments: { start: number; end: number }[];
  keys: FootageKeys;
  signal?: AbortSignal;
  plan?: Partial<FootagePlan>;
  /** The AI director's plan, one entry per sentence (moves, cuts, pace, graphics). */
  direction?: Direction;
  /** Reviews the finished video; weak shots are redone once. */
  review?: VideoReviewer;
};

/** A shot that is an explainer graphic instead of a picture. */
export const graphicShot = (graphic: Graphic): Shot => ({ kind: "image", file: "", source: "graphic", credit: "", attribution: "", illustrative: false, graphic });

/**
 * How the director wants shot `i`: its sentence's move and cut on the sentence's first shot; later shots of the same
 * sentence take the next moves in turn (a held sentence stays held) and cut with the style's punch.
 */
export function sceneDirection(pieces: Pick<ScenePiece, "sentence">[], i: number, direction: Direction | undefined, style: VideoStyle, dark = false): SceneDirection | undefined {
  const d = direction?.[pieces[i]!.sentence];
  if (!d) return dark ? { dark: true } : undefined;
  let k = 0;
  while (i - k - 1 >= 0 && pieces[i - k - 1]!.sentence === pieces[i]!.sentence) k++;
  const move: Move = k === 0 || d.move === "hold" ? d.move : DEFAULT_MOVES[(DEFAULT_MOVES.indexOf(d.move) + k + DEFAULT_MOVES.length) % DEFAULT_MOVES.length]!;
  const cut: Cut = k === 0 ? d.cut : style.punch > 0 ? "punch" : "cut";
  return { move, cut, ...(dark ? { dark: true } : {}) };
}

/** ffmpeg arguments that turn a graphic's drawn frames (a concat list) into a scene like any other. */
export function graphicSceneArgs(list: string, seconds: number, out: string, index: number, style: VideoStyle, dir?: SceneDirection): string[] {
  const n = Math.max(1, Math.round(Math.max(0.2, seconds) * 30));
  return [...HEAD, "-f", "concat", "-safe", "0", "-i", list, "-vf", `fps=30,scale=${NEWS_W}:${NEWS_H},setsar=1,${look(index, style, dir?.cut ? { cut: dir.cut } : undefined)}${SAME}`, "-frames:v", String(n), ...ENCODE, out];
}

type FootageExtra = {
  direction?: Direction;
  review?: VideoReviewer;
  /** A new picture for shot `i`, never one of `avoid` (the reviewer's rejects and what the video already uses). */
  replace?: (i: number, avoid: Set<string>) => Promise<Shot | null>;
};

async function renderWithFootage(
  dir: string,
  timeline: TimelineFrame[],
  common: Pick<NewsFrame, "category" | "channelName" | "dateLabel" | "outlets" | "kit">,
  wavFile: string,
  totalS: number,
  pieces: ScenePiece[],
  shots: (Shot | null)[],
  deadline: number,
  style: VideoStyle,
  extra: FootageExtra = {},
): Promise<NewsRender> {
  const left = () => Math.max(10_000, deadline - Date.now());
  const spans = pieces;
  let backdrop: string | null = null;
  const dark = new Set<number>();
  const scenes: string[] = [];
  const plainBackdrop = async () => {
    if (!backdrop) {
      backdrop = path.join(dir, "backdrop.png");
      await fs.writeFile(backdrop, await renderNewsBackdrop(common.category));
    }
    return backdrop;
  };
  /** Builds scene `i` (again, after a redo); an error message when it cannot. */
  const buildScene = async (i: number): Promise<string | null> => {
    const span = spans[i]!;
    const seconds = span.end - span.start;
    const sd = sceneDirection(pieces, i, extra.direction, style, dark.has(i));
    const out = path.join(dir, `scene${i}.mp4`);
    scenes[i] = out;
    const g = shots[i]?.graphic;
    if (g) {
      const times = graphicTimeline(g, seconds);
      const files: string[] = [];
      for (const [k, fr] of times.entries()) {
        const file = path.join(dir, `g${i}-${k}.png`);
        await fs.writeFile(file, await renderGraphicFrame(g, fr.t, common.category, common.kit));
        files.push(file);
      }
      const list = path.join(dir, `g${i}.txt`);
      await fs.writeFile(list, concatList(files, times.map((t) => t.seconds)));
      const r = await runProcess(ffmpegBinary(), graphicSceneArgs(list, seconds, out, i, style, sd), left());
      if (r.timedOut) return "FFmpeg timed out while animating a graphic.";
      if (r.code === 0) return null;
      // A graphic that cannot be made: the story's colours instead.
      shots[i] = null;
    }
    let shot: Shot = shots[i] ?? { kind: "image", file: await plainBackdrop(), source: "commons", credit: "", attribution: "", illustrative: false };
    let r = await runProcess(ffmpegBinary(), sceneArgs(shot, seconds, out, i, style, sd), left());
    if (r.code !== 0 && shot.file !== backdrop) {
      // A file ffmpeg cannot read: the colour background instead of losing the video.
      shots[i] = null;
      shot = { kind: "image", file: await plainBackdrop(), source: "commons", credit: "", attribution: "", illustrative: false };
      r = await runProcess(ffmpegBinary(), sceneArgs(shot, seconds, out, i, style, sd), left());
    }
    if (r.timedOut) return "FFmpeg timed out while preparing the footage.";
    if (r.code !== 0) return `FFmpeg could not prepare scene ${i + 1}: ${r.stderr.trim().split("\n").slice(-2).join(" ").slice(0, 200)}`;
    return null;
  };
  for (let i = 0; i < spans.length; i++) {
    const err = await buildScene(i);
    if (err) return { ok: false, error: err };
  }

  const drawn = new Map<string, string>();
  const shade = path.join(dir, "shade.png");
  await fs.writeFile(shade, await renderNewsShade());
  const out = path.join(dir, "out.mp4");
  /** Joins the scenes, lays the text over them, adds the sound and measures the result. */
  const compose = async (): Promise<{ ok: true; qa: QaFacts } | { ok: false; error: string }> => {
    const sceneList = path.join(dir, "scenes.txt");
    await fs.writeFile(sceneList, `ffconcat version 1.0\n${scenes.map((f) => `file '${f.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n")}\n`);
    const creditAt = (t: number) => {
      const i = spans.findIndex((sp) => t >= sp.start - 0.01 && t < sp.end);
      return shots[i < 0 ? spans.length - 1 : i]?.credit ?? "";
    };
    const files: string[] = [];
    for (const f of timeline) {
      const progress = Math.round((f.end / Math.max(0.1, totalS)) * 20) / 20;
      const credit = f.kind === "outro" ? "" : creditAt((f.start + f.end) / 2);
      const key = JSON.stringify([f.kind, f.headline, f.caption, f.word, f.pop, f.intro, credit]);
      let file = drawn.get(key);
      if (!file) {
        file = path.join(dir, `o${drawn.size}.png`);
        await fs.writeFile(file, await renderNewsOverlay({ ...common, ...f, progress, credit }));
        drawn.set(key, file);
      }
      files.push(file);
    }
    const overlayList = path.join(dir, "overlays.txt");
    await fs.writeFile(overlayList, concatList(files, timeline.map((f) => f.end - f.start)));
    const r = await runProcess(ffmpegBinary(), buildFootageArgs(sceneList, overlayList, wavFile, out, totalS, shade, style.ending === "fade"), left());
    if (r.timedOut) return { ok: false, error: "FFmpeg timed out while rendering the news video." };
    if (r.code !== 0) return { ok: false, error: `FFmpeg failed: ${r.stderr.trim().split("\n").slice(-3).join(" ").slice(0, 300)}` };
    const qa = await checkVideo(out, { width: NEWS_W, height: NEWS_H, durationS: totalS, sound: true }, left());
    if (!qa.ok) return { ok: false, error: `quality check: ${qa.problems.join("; ")}` };
    return { ok: true, qa: qa.facts };
  };
  let made = await compose();
  if (!made.ok) return made;

  // The final review: one frame of every shot, looked at with its sentence; weak shots are redone once.
  let review: RenderReview | undefined;
  if (extra.review) {
    const frames = async (): Promise<ReviewFrame[]> => {
      const list: ReviewFrame[] = [];
      for (const [i, p] of pieces.entries()) {
        const image = await grabFrame(out, Math.min(p.start + (p.end - p.start) * 0.62, totalS - 0.2), 360);
        if (!image) continue;
        const sh = shots[i];
        list.push({ index: i, image, say: p.want.say ?? p.want.scene, kind: !sh ? "plain" : sh.graphic ? "graphic" : sh.kind === "video" ? "footage" : "photo", query: p.want.subject?.trim() || p.want.scene });
      }
      return list;
    };
    const first = await extra.review(await frames(), 0);
    review = { checked: first.checked, ...(first.scores ? { scores: first.scores } : {}), notes: [...first.notes], redone: 0 };
    if (first.checked && first.weak.size) {
      const avoid = new Set(shots.map((sh) => sh?.id).filter((id): id is string => !!id));
      const redo: number[] = [];
      for (const [i, problem] of first.weak) {
        if (Date.now() > deadline - 90_000) break;
        const old = shots[i] ?? null;
        if (problem === "unreadable") {
          // Captions hard to read over this picture: the same picture, darker (a graphic is already dark enough).
          if (!old?.graphic) {
            dark.add(i);
            redo.push(i);
          }
          continue;
        }
        const fresh = extra.replace ? await extra.replace(i, avoid).catch(() => null) : null;
        if (fresh) {
          shots[i] = fresh;
          if (fresh.id) avoid.add(fresh.id);
          redo.push(i);
        } else if (problem !== "dull" || old?.graphic) {
          // Nothing better found: borrow a neighbouring picture rather than keep one that does not fit.
          const borrowed = fillGaps(pieces, shots.map((sh, k) => (k === i ? null : sh)))[i] ?? null;
          shots[i] = borrowed;
          redo.push(i);
        }
      }
      if (redo.length) {
        for (const i of redo) {
          const err = await buildScene(i);
          if (err) return { ok: false, error: err };
        }
        made = await compose();
        if (!made.ok) return made;
        const second = await extra.review(await frames(), 1);
        review = {
          checked: second.checked || first.checked,
          ...(second.scores ? { scores: second.scores } : first.scores ? { scores: first.scores } : {}),
          ...(first.scores && second.scores ? { before: first.scores } : {}),
          notes: [...first.notes, ...second.notes.map((n) => `after the redo: ${n}`)].slice(0, 16),
          redone: redo.length,
        };
        // The gate judges the redone video; when its review failed, the redo stands.
        if (second.checked && second.scores && overallScore(second.scores) < PASS_SCORE) {
          return { ok: false, refused: true, error: `video review: it scored ${overallScore(second.scores)}/10 after its weak shots were redone (${second.notes.slice(0, 2).join("; ") || "weak hook or pictures"})` };
        }
      }
    }
    if (review.redone === 0 && first.checked && first.scores && overallScore(first.scores) < PASS_SCORE) {
      return { ok: false, refused: true, error: `video review: it scored ${overallScore(first.scores)}/10 (${first.notes.slice(0, 2).join("; ") || "weak hook or pictures"})` };
    }
  }
  const bytes = new Uint8Array(await fs.readFile(out));
  if (bytes.byteLength < 10_000) return { ok: false, error: "FFmpeg produced an empty file." };
  const used = shots.filter((sh) => sh && !sh.graphic).length;
  const graphics = shots.filter((sh) => sh?.graphic).length;
  return {
    ok: true,
    bytes,
    durationMs: Math.round(totalS * 1000),
    frames: drawn.size,
    credits: footageCredits(shots),
    shots: used,
    qa: made.qa,
    aiStill: shots.some((sh) => sh?.source === "ai"),
    ...(graphics ? { graphics } : {}),
    ...(review ? { review } : {}),
  };
}

/** Draws the frames (identical ones once), writes the narration and muxes the MP4 in a temp folder that is removed after. */
export async function renderNewsShort(
  organizationId: number,
  timeline: TimelineFrame[],
  common: Pick<NewsFrame, "category" | "channelName" | "dateLabel" | "outlets" | "kit">,
  wav: Uint8Array,
  totalS: number,
  timeoutMs = 300_000,
  footage?: FootageRequest,
  style: VideoStyle = VIDEO_STYLES.explainer,
): Promise<NewsRender> {
  if (!(await ffmpegAvailable())) return { ok: false, error: "FFmpeg not available on this server." };
  const dir = path.join(orgDir(organizationId), `tmp-news-${randomBytes(8).toString("hex")}`);
  await fs.mkdir(dir, { recursive: true });
  let note: string | undefined;
  // Narration, music, a hit on the first frame, a whoosh on every cut and a chime for the ending, in one track.
  const writeSound = async (cuts: number[], sentenceCuts: number[]) => {
    const file = path.join(dir, "sound.wav");
    let bytes = wav;
    try {
      const v = decodeWav(wav);
      const outroAt = timeline.find((f) => f.kind === "outro")?.start;
      const seed = seedFor(timeline[0]?.headline ?? "");
            // the style decides where whooshes land and whether the first frame gets a hit
      const whooshes = style.whoosh === "every" ? cuts : style.whoosh === "sentences" ? sentenceCuts : [];
      const mood = style.name === "calm" ? "serious" : moodFor(common.category);
      bytes = encodeWav(mixSoundtrack({ voice: v.pcm, rate: v.rate, totalS, mood, cuts: whooshes, hit: style.hit, outroAt, seed }), v.rate);
    } catch {
      // the narration alone
    }
    await fs.writeFile(file, bytes);
    return file;
  };
  try {
    // Real footage and photos when any can be found; the text-card video otherwise, or when the footage render fails.
    if (footage && footage.wants.length === footage.segments.length && footage.wants.length > 0) {
      // A new picture every few seconds (the director's pace when there is a plan); a graphic takes its sentence's first shot.
      const direction = footage.direction && footage.direction.length === footage.wants.length ? footage.direction : undefined;
      const graphicAt = new Set(direction?.flatMap((d, i) => (d.graphic ? [i] : [])) ?? []);
      const split = splitScenes(sceneSpans(footage.segments, totalS), footage.wants, style.maxShotS, { pace: direction?.map((d) => d.pace), graphicAt });
      const isGraphic = split.map((p, k) => graphicAt.has(p.sentence) && (k === 0 || split[k - 1]!.sentence !== p.sentence));
      const real = split.map((_, k) => k).filter((k) => !isGraphic[k]);
      const gathered = await gatherFootage(real.map((k) => split[k]!.want), dir, { keys: footage.keys, signal: footage.signal, ...footage.plan });
      const found: (Shot | null)[] = split.map((p, k) => (isGraphic[k] ? graphicShot(direction![p.sentence]!.graphic!) : null));
      real.forEach((k, j) => {
        found[k] = gathered[j] ?? null;
      });
      if (found.some((f) => f && !f.graphic)) {
        const merged = mergeEmpty(split, found);
        const pieces = merged.pieces;
        const shots = fillGaps(pieces, merged.shots);
        const wavFile = await writeSound(
          pieces.map((p) => p.start),
          pieces.filter((p, k) => k > 0 && p.sentence !== pieces[k - 1]!.sentence).map((p) => p.start),
        );
        // A reviewer's rejected shot gets a new search in its own folder (file names there cannot clash).
        const replace = async (i: number, avoid: Set<string>): Promise<Shot | null> => {
          const p = pieces[i]!;
          const sub = path.join(dir, `redo${i}-${randomBytes(3).toString("hex")}`);
          await fs.mkdir(sub, { recursive: true });
          const [s] = await gatherFootage([{ ...p.want, seconds: p.end - p.start }], sub, { keys: footage.keys, signal: footage.signal, ...footage.plan, avoid });
          return s ?? null;
        };
        const r = await renderWithFootage(dir, timeline, common, wavFile, totalS, pieces, shots, Date.now() + timeoutMs * 2, style, { direction, review: footage.review, replace });
        if (r.ok || r.refused) return r;
        note = `Made without footage: ${r.error}`;
      } else note = "No suitable footage or photos were found, so the video uses text cards.";
    }
    const drawn = new Map<string, string>();
    const files: string[] = [];
    for (const f of timeline) {
      // The progress bar moves in steps of 5% so neighbouring frames can share one image.
      const progress = Math.round((f.end / Math.max(0.1, totalS)) * 20) / 20;
      const key = JSON.stringify([f.kind, f.headline, f.caption, f.word, f.pop, f.intro]);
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
    const starts = timeline.filter((f, i) => i > 0 && f.step !== timeline[i - 1]!.step).map((f) => f.start);
    const wavFile = await writeSound(starts, starts);
    const out = path.join(dir, "out.mp4");
    const r = await runProcess(ffmpegBinary(), buildNewsArgs(list, wavFile, out), timeoutMs);
    if (r.timedOut) return { ok: false, error: "FFmpeg timed out while rendering the news video." };
    if (r.code !== 0) return { ok: false, error: `FFmpeg failed: ${r.stderr.trim().split("\n").slice(-3).join(" ").slice(0, 300)}` };
    const qa = await checkVideo(out, { width: NEWS_W, height: NEWS_H, durationS: totalS, sound: true });
    if (!qa.ok) return { ok: false, error: `The video failed its quality check, so it was not saved: ${qa.problems.join("; ")}` };
    const bytes = new Uint8Array(await fs.readFile(out));
    if (bytes.byteLength < 10_000) return { ok: false, error: "FFmpeg produced an empty file." };
    return { ok: true, bytes, durationMs: Math.round(totalS * 1000), frames: drawn.size, qa: qa.facts, ...(note ? { note } : {}) };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
