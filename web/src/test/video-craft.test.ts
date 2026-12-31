import { describe, expect, it } from "vitest";
import { chime, decodeWav, encodeWav, impact, mixSoundtrack, moodFor, polishVoice, synthMusic, voiceEnvelope, whoosh } from "@/server/media/soundtrack";
import { OPENINGS, STRUCTURES, VIDEO_STYLES, chooseCreative, pickFor, seedFor, videoScore, type CreativeHistory } from "@/server/media/video-craft";
import { judgeQa, parseQaLog } from "@/server/media/qa";
import { buildFootageArgs, buildNewsTimeline, fillGaps, mergeEmpty, sceneArgs, splitScenes, wordTimes, OUTRO_S } from "@/server/shorts/render";
import { relevantTo, type Shot } from "@/server/shorts/footage";
import { buildTimelineArgs, planAdTimeline, pushZooms, PUSH_ZOOM } from "@/server/creative/video";
import { adLine, adSoundtrack, placeNarration } from "@/server/creative/ad-sound";
import { joinClips } from "@/server/shorts/tts";
import type { AdScene } from "@/server/creative/copy";
import type { NewsScript } from "@/server/shorts/script";

const RATE = 24_000;
const rms = (a: Float32Array, from: number, to: number) => {
  let s = 0;
  for (let i = from; i < to; i++) s += a[i]! * a[i]!;
  return Math.sqrt(s / Math.max(1, to - from));
};
const tone = (seconds: number, at = 0, total = seconds) => {
  const a = new Float32Array(Math.round(total * RATE));
  for (let i = Math.round(at * RATE); i < Math.round((at + seconds) * RATE) && i < a.length; i++) a[i] = 0.5 * Math.sin((2 * Math.PI * 220 * i) / RATE);
  return a;
};

describe("generated sound", () => {
  it("makes a music bed of the right length with no broken samples, in a mood for each story", () => {
    const m = synthMusic(5, "urgent", RATE, 3);
    expect(m.length).toBe(5 * RATE);
    expect(m.every((x) => Number.isFinite(x) && Math.abs(x) <= 0.91)).toBe(true);
    expect(rms(m, 0, m.length)).toBeGreaterThan(0.05);
    expect(moodFor("politics")).toBe("urgent");
    expect(moodFor("sports")).toBe("epic");
    expect(moodFor("whatever")).toBe("warm");
    for (const fx of [whoosh(), impact(), chime()]) expect(fx.every((x) => Number.isFinite(x) && Math.abs(x) <= 0.96)).toBe(true);
  });

  it("cleans the voice: no rumble, a steady peak", () => {
    const v = tone(1);
    for (let i = 0; i < v.length; i++) v[i]! += 0.3; // DC offset (rumble at 0 Hz)
    const p = polishVoice(v, RATE);
    const mean = p.reduce((a, x) => a + x, 0) / p.length;
    expect(Math.abs(mean)).toBeLessThan(0.02);
    expect(Math.max(...p.map(Math.abs))).toBeCloseTo(0.8, 2);
  });

  it("turns the music down while the voice speaks (and just before), up in the pauses, in stereo", () => {
    const total = 6;
    const voice = tone(2, 2, total);
    const [l, r] = mixSoundtrack({ voice, rate: RATE, totalS: total, mood: "warm", hit: false });
    expect(l.length).toBe(total * RATE);
    expect(r.length).toBe(total * RATE);
    const clean = polishVoice(voice, RATE);
    const music = l.map((x, i) => x - clean[i]!);
    const during = rms(music, Math.round(2.6 * RATE), Math.round(3.6 * RATE));
    const alone = rms(music, Math.round(4.8 * RATE), Math.round(5.2 * RATE));
    expect(during).toBeLessThan(alone * 0.6);
    const env = voiceEnvelope(clean, RATE, clean.length);
    expect(env[Math.round(1 * RATE)]).toBeLessThan(0.01);
    expect(env[Math.round(2.5 * RATE)]).toBeGreaterThan(0.1);
    // music is wider than the voice: the channels differ
    expect(l.some((x, i) => Math.abs(x - r[i]!) > 0.001)).toBe(true);
  });

  it("writes and reads WAV, mono and stereo", () => {
    const a = tone(0.1);
    const back = decodeWav(encodeWav(a, RATE));
    expect(back.rate).toBe(RATE);
    expect(back.pcm.length).toBe(a.length);
    expect(back.pcm[100]).toBeCloseTo(a[100]!, 3);
    const st = encodeWav([a, a], RATE);
    expect(Buffer.from(st).readUInt16LE(22)).toBe(2);
    expect(decodeWav(st).pcm.length).toBe(a.length);
    expect(() => decodeWav(new Uint8Array(10))).toThrow();
  });

  it("varies openings and seeds by story, the same story always getting the same", () => {
    expect(pickFor(OPENINGS, "story a")).toBe(pickFor(OPENINGS, "story a"));
    const picks = new Set(["a", "b", "c", "d", "e", "f", "g", "h"].map((k) => pickFor(OPENINGS, k)));
    expect(picks.size).toBeGreaterThan(1);
    expect(seedFor("x")).not.toBe(seedFor("y"));
  });
});

describe("pictures that keep moving", () => {
  it("times each word of a caption across its span", () => {
    const w = wordTimes("Nine tonnes of fireworks", 2, 4);
    expect(w).toHaveLength(4);
    expect(w[0]!.start).toBe(2);
    expect(w[3]!.end).toBe(4);
    for (let i = 1; i < w.length; i++) expect(w[i]!.start).toBeCloseTo(w[i - 1]!.end, 3);
    expect(w[3]!.end - w[3]!.start).toBeGreaterThan(w[2]!.end - w[2]!.start);
  });

  it("pops each caption in and scales the title in at the start, without gaps in time", () => {
    const script: NewsScript = { title: "A title", hook: "A hook that is long enough to read.", lines: [{ say: "One sentence here for the test.", screen: "One" }], summary: "s", hashtags: [] };
    const seg = [{ start: 0.15, end: 2.5 }, { start: 2.8, end: 5 }];
    const tl = buildNewsTimeline(script, seg, 5.2 + OUTRO_S);
    expect(tl[0]).toMatchObject({ intro: true, pop: expect.any(Number) });
    expect(tl.filter((f) => f.pop !== undefined && f.kind === "line").length).toBeGreaterThan(0);
    expect(tl.filter((f) => f.word !== undefined).length).toBeGreaterThan(6);
    for (let i = 1; i < tl.length; i++) expect(tl[i]!.start).toBeCloseTo(tl[i - 1]!.end, 3);
  });

  it("cuts long sentences into shots of a few seconds, the first looking for the subject", () => {
    const pieces = splitScenes([{ start: 0, end: 2.5 }, { start: 2.5, end: 9.5 }], [{ scene: "harbour", subject: "Sydney", seconds: 0 }, { scene: "fireworks", subject: "Opera House", seconds: 0 }]);
    expect(pieces.filter((p) => p.sentence === 0)).toHaveLength(1);
    const second = pieces.filter((p) => p.sentence === 1);
    expect(second.length).toBeGreaterThanOrEqual(2);
    expect(second[0]!.want.subject).toBe("Opera House");
    expect(second[1]!.want.subject).toBeUndefined();
    expect(second[second.length - 1]!.end).toBe(9.5);
    for (const p of pieces) expect(p.end - p.start).toBeLessThanOrEqual(3.6);
  });

  it("stretches a found shot over a missing one in the same sentence, and borrows a neighbour when a sentence found none", () => {
    const shot = (file: string, kind: Shot["kind"] = "image", duration?: number): Shot => ({ kind, file, source: "commons", credit: "c", attribution: "a", illustrative: true, ...(duration ? { duration } : {}) });
    const pieces = [
      { start: 0, end: 2, want: { scene: "a", seconds: 2 }, sentence: 0 },
      { start: 2, end: 4, want: { scene: "b", seconds: 2 }, sentence: 1 },
      { start: 4, end: 6, want: { scene: "b", seconds: 2 }, sentence: 1 },
      { start: 6, end: 8, want: { scene: "c", seconds: 2 }, sentence: 2 },
    ];
    const merged = mergeEmpty(pieces, [shot("v.webm", "video", 10), null, shot("p.jpg"), null]);
    expect(merged.pieces.map((p) => [p.start, p.end])).toEqual([[0, 2], [2, 6], [6, 8]]);
    expect(merged.shots.map((s) => s?.file ?? null)).toEqual(["v.webm", "p.jpg", null]);
    const filled = fillGaps(merged.pieces, [shot("v.webm", "video", 10), null, null]);
    expect(filled[1]).toMatchObject({ file: "v.webm", skip: 2 });
    expect(fillGaps([{ start: 0, end: 1 }], [null])).toEqual([null]);
  });

  it("moves, cuts and flashes the way the style says", () => {
    const v = sceneArgs({ kind: "video", file: "c.mp4", duration: 20 }, 3, "s.mp4", 3, VIDEO_STYLES.energetic).join(" ");
    expect(v).toMatch(/zoompan=z='1\+0\.1\*max\(0,1-on\/8\)/);
    expect(v).toMatch(/fade=t=in:st=0:d=0\.16:color=white/);
    expect(v).toMatch(/vignette/);
    const calm = sceneArgs({ kind: "video", file: "c.mp4", duration: 20 }, 3, "s.mp4", 3, VIDEO_STYLES.calm).join(" ");
    expect(calm).toMatch(/zoompan=z='1\+0\.03\*on/);
    expect(calm).not.toMatch(/color=white/);
    expect(sceneArgs({ kind: "video", file: "c.mp4", duration: 20 }, 3, "s.mp4", 1, VIDEO_STYLES.energetic).join(" ")).not.toMatch(/color=white/);
    const p = sceneArgs({ kind: "image", file: "p.jpg" }, 3, "s.mp4", 2).join(" ");
    expect(p).toMatch(/\(3-2\*on\/90\)/);
    expect(p).not.toMatch(/color=white/);
    const again = sceneArgs({ kind: "video", file: "c.mp4", duration: 20, skip: 4.5 }, 3, "s.mp4", 0);
    expect(again[again.indexOf("-ss") + 1]).toBe("4.50");
  });

  it("lays the shade under the text and fades out at the end", () => {
    const a = buildFootageArgs("s.txt", "o.txt", "v.wav", "out.mp4", 20, "shade.png");
    const graph = a[a.indexOf("-filter_complex") + 1]!;
    expect(graph).toContain("[3:v]format=rgba[s]");
    expect(graph).toContain("fade=t=out:st=19.50:d=0.5");
    const loop = buildFootageArgs("s.txt", "o.txt", "v.wav", "out.mp4", 20, "shade.png", false);
    expect(loop[loop.indexOf("-filter_complex") + 1]).not.toContain("fade=t=out");
    expect(a[a.indexOf("-af") + 1]).toContain("loudnorm=I=-14:TP=-1");
  });

  it("keeps only Commons files whose name or categories match the search", () => {
    expect(relevantTo("crowd celebrating new year", "File:New Year celebration in Sydney.webm")).toBe(true);
    expect(relevantTo("crowd celebrating new year", "File:The Making of Harry Potter (The Monster Book of Monsters).webm")).toBe(false);
    expect(relevantTo("at", "anything")).toBe(true);
  });
});

describe("narrated ads", () => {
  const scenes: AdScene[] = [
    { kind: "hook", headline: "Mornings lost to posting", caption: "Five apps, ten tabs.", say: "You know that feeling when posting eats your morning?" },
    { kind: "solution", headline: "Meet Aura", caption: "It plans and posts for you." },
    { kind: "cta", headline: "Try Aura", caption: "Start at example.com" },
  ];

  it("reads the narrator's line, or the headline and caption together", () => {
    expect(adLine(scenes[0]!)).toBe("You know that feeling when posting eats your morning?");
    expect(adLine(scenes[1]!)).toBe("Meet Aura. It plans and posts for you.");
  });

  it("makes each scene long enough for its line and starts the voice with the scene", () => {
    const short = planAdTimeline(scenes);
    const long = planAdTimeline(scenes, [9, 0, 0]);
    expect(long.totalS).toBeGreaterThan(short.totalS + 3);
    const clip = (s: number) => new Float32Array(Math.round(s * RATE)).fill(0.3);
    const n = joinClips([clip(4), clip(1), clip(1)], [0.3, 0.3], RATE);
    const placed = placeNarration(scenes, n);
    expect(placed.plan.cues[1]!.start - placed.plan.cues[0]!.start).toBeGreaterThan(4.4);
    const at = Math.round((placed.plan.cues[1]!.start + 0.35 + 0.1) * RATE);
    expect(Math.abs(placed.voice[at]!)).toBeGreaterThan(0.1);
    expect(placed.plan.cues[0]!.text).toBe(adLine(scenes[0]!));
  });

  it("narrates in English, music and effects only otherwise or without a voice", async () => {
    const clip = (s: number) => new Float32Array(Math.round(s * RATE)).fill(0.2);
    const fake = async (lines: string[]) => joinClips(lines.map(() => clip(1.5)), lines.slice(1).map(() => 0.3), RATE);
    const en = await adSoundtrack(scenes, { language: "en", key: "k", narrate: fake, ttsAvailable: async () => true });
    expect(en.narrated).toBe(true);
    expect(decodeWav(en.wav).pcm.length).toBe(Math.ceil(en.plan.totalS * RATE));
    const fr = await adSoundtrack(scenes, { language: "fr", key: "k", narrate: fake, ttsAvailable: async () => true });
    expect(fr.narrated).toBe(false);
    expect(fr.note).toMatch(/language/);
    const none = await adSoundtrack(scenes, { language: "en", key: "k", narrate: fake, ttsAvailable: async () => false });
    expect(none.narrated).toBe(false);
    const broken = await adSoundtrack(scenes, { language: "en", key: "k", narrate: async () => Promise.reject(new Error("model missing")), ttsAvailable: async () => true });
    expect(broken.note).toMatch(/model missing/);
  });

  it("moves slowly through each scene without a jump between its two frames, and muxes the sound", () => {
    const plan = planAdTimeline(scenes);
    const z = pushZooms(plan.items);
    expect(z).toHaveLength(plan.items.length);
    expect(z[0]![0]).toBe(1);
    expect(z[1]![1]).toBeCloseTo(1 + PUSH_ZOOM, 5);
    expect(z[1]![0]).toBeLessThanOrEqual(z[0]![1]);
    const files = plan.items.map((_, i) => `f${i}.png`);
    const a = buildTimelineArgs(files, "out.mp4", plan.items, "sound.wav", { width: 1080, height: 1920 });
    const graph = a[a.indexOf("-filter_complex") + 1]!;
    expect(graph).toContain("zoompan");
    expect(a).toContain(`${files.length}:a`);
    expect(a).not.toContain("-an");
    const silent = buildTimelineArgs(files, "out.mp4", plan.items);
    expect(silent).toContain("-an");
    expect(silent).toContain("-loop");
  });
});

describe("creative director", () => {
  const seq = (...xs: number[]) => {
    let i = 0;
    return () => xs[i++ % xs.length]!;
  };
  const none: CreativeHistory = { recent: [], results: [] };

  it("picks a style that suits the story and never the same opening or structure as the last videos", () => {
    const recent = [{ style: "explainer", opening: OPENINGS[0], structure: STRUCTURES[0] }, { opening: OPENINGS[1], structure: STRUCTURES[1] }, { opening: OPENINGS[2] }];
    for (let k = 0; k < 20; k++) {
      const p = chooseCreative("tech", { recent, results: [] }, Math.random);
      expect(["explainer", "energetic", "cinematic"]).toContain(p.style);
      expect(p.style).not.toBe("explainer");
      expect(OPENINGS.slice(0, 3)).not.toContain(p.opening);
      expect(STRUCTURES.slice(0, 2)).not.toContain(p.structure);
    }
    expect(chooseCreative("sports", none, seq(0.1)).style).not.toBe("calm");
  });

  it("makes somber stories calm", () => {
    expect(chooseCreative("world", none, Math.random, true)).toMatchObject({ style: "calm" });
  });

  it("leans on the style with the best measured results, while still exploring", () => {
    const results = [
      ...Array.from({ length: 4 }, () => ({ style: "cinematic", score: 900 })),
      ...Array.from({ length: 4 }, () => ({ style: "explainer", score: 100 })),
    ];
    const best = chooseCreative("tech", { recent: [], results }, seq(0.5, 0.2, 0.5));
    expect(best.style).toBe("cinematic");
    expect(best.why).toMatch(/best measured/);
    const explore = chooseCreative("tech", { recent: [], results }, seq(0.5, 0.5, 0.95, 0));
    expect(explore.why).toMatch(/exploring/);
    const few = chooseCreative("tech", { recent: [], results: results.slice(0, 2) }, seq(0.5));
    expect(few.why).toMatch(/not enough results/);
  });

  it("scores videos by views, likes, comments and shares", () => {
    expect(videoScore({ views: 100, likes: 2, comments: 1 })).toBe(140);
    expect(videoScore({ likes: 3 })).toBeNull();
    expect(videoScore(null)).toBeNull();
    expect(() => pickFor([], "x")).toThrow();
  });
});

describe("quality check", () => {
  const log = [
    "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'out.mp4':",
    "  Duration: 00:00:25.20, start: 0.000000, bitrate: 2379 kb/s",
    "  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709, progressive), 1080x1920 [SAR 1:1 DAR 9:16], 2210 kb/s, 30 fps",
    "[Parsed_blackdetect_0 @ 0] black_start:13.4 black_end:14.4 black_duration:0.966667",
    "[silencedetect @ 0] silence_end: 9 | silence_duration: 1.6",
    "[Parsed_ebur128_0 @ 0] Summary:",
    "  Integrated loudness:",
    "    I:         -15.3 LUFS",
  ].join("\n");

  it("reads size, length, black, silence and loudness from FFmpeg's log", () => {
    expect(parseQaLog(log)).toEqual({ durationS: 25.2, width: 1080, height: 1920, lufs: -15.3, blackS: 0.966667, longestSilenceS: 1.6 });
  });

  it("passes a good video and names every problem in a bad one", () => {
    const want = { width: 1080, height: 1920, durationS: 25, sound: true };
    expect(judgeQa(parseQaLog(log), want).ok).toBe(true);
    const bad = judgeQa({ durationS: 12, width: 1280, height: 720, lufs: -40, blackS: 6, longestSilenceS: 5 }, want);
    expect(bad.ok).toBe(false);
    expect(bad.problems.join(" | ")).toMatch(/1280x720.*length is 12\.0.*black.*silent.*silence/);
    expect(judgeQa({ ...parseQaLog(log), lufs: null }, want).problems).toContain("no sound track");
  });
});
