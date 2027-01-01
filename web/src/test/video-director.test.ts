import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const runAI = vi.fn();
vi.mock("@/server/ai/gateway", async (orig) => ({ ...(await orig<typeof import("@/server/ai/gateway")>()), runAI: (...a: unknown[]) => runAI(...a) }));

const { settleDirection, directVideo, MAX_GRAPHICS } = await import("@/server/shorts/director");
const { countUp, graphicNumbersOk, graphicTimeline, numbersIn, renderGraphicFrame } = await import("@/server/shorts/graphics");
const { videoReviewer, overallScore, PASS_SCORE } = await import("@/server/shorts/review");
const { buildNewsTimeline, renderNewsShort, sceneArgs, sceneDirection, splitScenes } = await import("@/server/shorts/render");
const { VIDEO_STYLES } = await import("@/server/media/video-craft");
const { renderNewsBackdrop } = await import("@/server/shorts/frames");
const { encodeWav } = await import("@/server/shorts/tts");
const { ffmpegAvailable } = await import("@/server/creative/video");
/** The full render needs FFmpeg (the servers and a developer machine have it; the CI runner does not). */
const hasFfmpeg = await ffmpegAvailable();
import type { Db } from "@/db";
import type { NewsScript } from "@/server/shorts/script";
import type { Candidate } from "@/server/shorts/footage";
import type { ReviewFrame, VideoReview } from "@/server/shorts/review";

const db = {} as Db;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("the AI director's plan", () => {
  const raw = (shots: object[]) => ({ shots: shots as never });

  it("gives every sentence a move, cut and pace, filling gaps with the style's defaults", () => {
    const { direction } = settleDirection(raw([{ n: 1, move: "pan_left", cut: "flash", pace: 3, why: "reveal" }]), { sentences: 3, style: VIDEO_STYLES.energetic, facts: "" });
    expect(direction).toHaveLength(3);
    expect(direction[0]).toMatchObject({ move: "push_in", cut: "punch", pace: 2 });
    expect(direction[1]).toMatchObject({ move: "pan_left", cut: "flash", pace: 3, why: "reveal" });
    expect(direction[2]!.move).toBe("pull_out");
  });

  it("keeps gentle styles gentle, never flashes the first frame and never flashes twice in a row", () => {
    const calm = settleDirection(raw([{ n: 0, move: "hold", cut: "flash", pace: 1 }, { n: 1, move: "push_in", cut: "punch", pace: 1 }, { n: 2, move: "hold", cut: "flash", pace: 1 }]), { sentences: 3, style: VIDEO_STYLES.calm, facts: "" }).direction;
    expect(calm.map((d) => d.cut)).toEqual(["cut", "cut", "dip"]);
    const loud = settleDirection(raw([{ n: 0, move: "push_in", cut: "flash", pace: 2 }, { n: 1, move: "push_in", cut: "flash", pace: 2 }, { n: 2, move: "push_in", cut: "flash", pace: 2 }]), { sentences: 3, style: VIDEO_STYLES.energetic, facts: "" }).direction;
    expect(loud.map((d) => d.cut)).toEqual(["punch", "flash", "punch"]);
  });

  it("allows graphics only on lines, at most two, and only with numbers found in the sources", () => {
    const facts = "The BBC reports 1,200 homes lost power and prices rose 4.5% in 2026.";
    const { direction, dropped } = settleDirection(
      raw([
        { n: 0, move: "push_in", cut: "cut", pace: 2, graphic: { type: "points", title: "Key facts", items: ["One", "Two"] } },
        { n: 1, move: "hold", cut: "cut", pace: 1, graphic: { type: "number", value: "1200", suffix: "homes", label: "lost power" } },
        { n: 2, move: "hold", cut: "cut", pace: 1, graphic: { type: "bars", title: "Prices", unit: "%", items: [{ label: "2026", value: 4.5 }, { label: "2025", value: 3.1 }] } },
        { n: 3, move: "hold", cut: "cut", pace: 1, graphic: { type: "timeline", steps: [{ when: "2026", what: "Prices rose" }, { when: "Now", what: "Power back" }] } },
        { n: 4, move: "hold", cut: "cut", pace: 1, graphic: { type: "number", value: "7", label: "bad shape", extra: 1 } },
      ]),
      { sentences: 5, style: VIDEO_STYLES.explainer, facts },
    );
    expect(direction[0]!.graphic).toBeUndefined();
    expect(direction[1]!.graphic).toMatchObject({ type: "number", value: "1200" });
    // 3.1 is not in the sources: the bar chart is dropped, so the timeline is the second graphic.
    expect(direction[2]!.graphic).toBeUndefined();
    expect(direction[3]!.graphic).toMatchObject({ type: "timeline" });
    expect(direction.filter((d) => d.graphic)).toHaveLength(MAX_GRAPHICS);
    expect(dropped.join(" | ")).toMatch(/hook: no graphic.*not in the sources.*more than 2 graphics/);
  });

  it("reads numbers the way sources write them", () => {
    expect(numbersIn("1,200 people, 4.5% and 3,5 km in 2026")).toEqual(["1200", "4.5", "3.5", "2026"]);
    expect(graphicNumbersOk({ type: "versus", left: { label: "Before", value: "1,200" }, right: { label: "After", value: "300" } }, "from 1200 to 300")).toBe(true);
    expect(graphicNumbersOk({ type: "versus", left: { label: "Before", value: "1,200" }, right: { label: "After", value: "301" } }, "from 1200 to 300")).toBe(false);
    expect([countUp("1,200", 0), countUp("4.5", 0.5).includes("."), countUp("1,200", 1)]).toEqual(["0", true, "1,200"]);
  });

  it("asks the AI once and drops what breaks the rules", async () => {
    runAI.mockReset();
    runAI.mockResolvedValueOnce({ ok: true, costMicros: 9, data: { shots: [{ n: 0, move: "tilt_up", cut: "punch", pace: 2, why: "" }, { n: 1, move: "hold", cut: "cut", pace: 1, graphic: { type: "number", value: "99", label: "made up" }, why: "" }] } });
    const script: NewsScript = { title: "T", hook: "A hook.", lines: [{ say: "Prices rose 4.5 percent.", screen: "Prices up" }], summary: "S", hashtags: [] };
    const r = await directVideo(db, { organizationId: 1, productId: 2, script, category: "business", style: VIDEO_STYLES.explainer, sources: "- [BBC] Prices rose 4.5%" });
    expect(runAI.mock.calls[0]![1]).toMatchObject({ purpose: "news shorts: direct", playbook: false });
    expect(r.direction).toHaveLength(2);
    expect(r.direction![0]!.move).toBe("tilt_up");
    expect(r.direction![1]!.graphic).toBeUndefined();
    expect(r.notes[0]).toMatch(/not in the sources/);
    runAI.mockResolvedValueOnce({ ok: false, reason: "error", message: "no model", costMicros: 0 });
    expect((await directVideo(db, { organizationId: 1, productId: 2, script, category: "business", style: VIDEO_STYLES.explainer, sources: "" })).direction).toBeNull();
  });
});

describe("drawing the graphics", () => {
  it("animates at 15 frames a second for a moment, then holds, filling the whole shot", () => {
    const g = { type: "timeline" as const, steps: [{ when: "2019", what: "A" }, { when: "2020", what: "B" }, { when: "2021", what: "C" }] };
    const times = graphicTimeline(g, 3);
    expect(times.length).toBeGreaterThan(15);
    expect(times.at(-1)!.t).toBe(1);
    expect(times.reduce((a, t) => a + t.seconds, 0)).toBeCloseTo(3, 5);
  });

  it("draws every kind of graphic as a full vertical frame", async () => {
    const kinds = [
      { type: "number" as const, value: "4.2", prefix: "$", suffix: "billion", label: "raised this year" },
      { type: "bars" as const, title: "Votes", unit: "%", items: [{ label: "Yes", value: 52 }, { label: "No", value: 48 }] },
      { type: "versus" as const, title: "Then and now", left: { label: "2019", value: "12" }, right: { label: "2026", value: "40" } },
      { type: "points" as const, title: "What to know", items: ["Talks resume", "Both sides attend"] },
    ];
    for (const g of kinds) {
      const png = await renderGraphicFrame(g, 0.5, "business");
      expect([...png.slice(1, 4)].map((c) => String.fromCharCode(c)).join("")).toBe("PNG");
      const view = new DataView(png.buffer, png.byteOffset);
      expect([view.getUint32(16), view.getUint32(20)]).toEqual([1080, 1920]);
    }
  }, 60_000);
});

describe("directed shots", () => {
  it("splits sentences by the director's pace and gives a graphic room to be read", () => {
    const spans = [{ start: 0, end: 6 }, { start: 6, end: 9 }];
    const wants = [{ scene: "a", seconds: 0 }, { scene: "b", seconds: 0 }];
    expect(splitScenes(spans, wants, 3.4, { pace: [1, 3] }).map((p) => p.sentence)).toEqual([0, 1, 1]);
    expect(splitScenes(spans, wants, 3.4, { pace: [3, 3], graphicAt: new Set([1]) }).map((p) => p.sentence)).toEqual([0, 0, 0, 1]);
  });

  it("moves and cuts each shot the way the director asked", () => {
    const pieces = [{ sentence: 0 }, { sentence: 0 }, { sentence: 1 }];
    const direction = [{ move: "pan_left" as const, cut: "dip" as const, pace: 2 as const }, { move: "hold" as const, cut: "flash" as const, pace: 1 as const }];
    expect(sceneDirection(pieces, 0, direction, VIDEO_STYLES.cinematic)).toEqual({ move: "pan_left", cut: "dip" });
    // A move outside the usual turn (a pan left) is followed by the turn from its start.
    expect(sceneDirection(pieces, 1, direction, VIDEO_STYLES.cinematic)).toEqual({ move: "push_in", cut: "punch" });
    expect(sceneDirection(pieces, 2, direction, VIDEO_STYLES.cinematic, true)).toEqual({ move: "hold", cut: "flash", dark: true });
    expect(sceneDirection(pieces, 0, undefined, VIDEO_STYLES.cinematic)).toBeUndefined();

    const dip = sceneArgs({ kind: "image", file: "p.jpg" }, 3, "s.mp4", 0, VIDEO_STYLES.cinematic, { move: "pan_left", cut: "dip", dark: true }).join(" ");
    expect(dip).toMatch(/x='\(iw-iw\/zoom\)\*\(1-/);
    expect(dip).toContain("color=black");
    expect(dip).toContain("brightness=-0.1");
    const video = sceneArgs({ kind: "video", file: "c.mp4", duration: 20 }, 3, "s.mp4", 3, VIDEO_STYLES.energetic, { move: "pull_out", cut: "cut" }).join(" ");
    // The director's plain cut: no punch and none of the style's rhythmic flashes.
    expect(video).toContain("z='1+0.05*(1-on/90)'");
    expect(video).not.toContain("color=white");
  });
});

describe("the final review", () => {
  it("maps the AI's verdicts to shots and scores the video", async () => {
    runAI.mockReset();
    runAI.mockResolvedValueOnce({ ok: true, costMicros: 11, data: { frames: [{ n: 1, problem: "none", why: "" }, { n: 2, problem: "off_topic", why: "a different city" }], hook: 7, clarity: 6, relevance: 5 } });
    const frame = (index: number): ReviewFrame => ({ index, image: { mime: "image/jpeg", data: "eA==" }, say: `sentence ${index}`, kind: "photo", query: "city" });
    const r = await videoReviewer(db, { organizationId: 1, productId: 2, story: "A story" })([frame(0), frame(3)], 0);
    expect(runAI.mock.calls[0]![1]).toMatchObject({ purpose: "news shorts: review", playbook: false });
    expect((runAI.mock.calls[0]![1] as { images: unknown[] }).images).toHaveLength(2);
    expect([...r.weak]).toEqual([[3, "off_topic"]]);
    expect(r).toMatchObject({ checked: true, scores: { hook: 7, clarity: 6, relevance: 5 }, costMicros: 11 });
    expect(overallScore(r.scores!)).toBe(6);
    runAI.mockResolvedValueOnce({ ok: false, reason: "error", message: "no model", costMicros: 0 });
    expect((await videoReviewer(db, { organizationId: 1, productId: 2, story: "A" })([frame(0)], 0)).checked).toBe(false);
  });

  it.skipIf(!hasFfmpeg)("renders a directed video with a graphic, redoes the shots the reviewer flags, and refuses a weak video", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "directed-"));
    const png = await renderNewsBackdrop("science");
    const page = (title: string) => ({ title: `File:Night sky aurora ${title}.jpg`, imageinfo: [{ thumburl: `https://upload.wikimedia.org/${title}.jpg`, width: 1200, height: 2000, mime: "image/jpeg", extmetadata: { LicenseShortName: { value: "CC0" }, Artist: { value: title } } }] });
    const fetcher = async (url: string) => (url.startsWith("https://commons.wikimedia.org/") ? json({ query: { pages: [page("First"), page("Second"), page("Third")] } }) : json({}, 404));
    const download = async (_c: Candidate, file: string) => fs.writeFile(file, png);
    const script: NewsScript = { title: "Northern lights seen far south", hook: "The sky turned pink last night.", lines: [{ say: "Two key things happened.", screen: "Two things" }], summary: "S", hashtags: [] };
    const segments = [{ start: 0, end: 4.6 }, { start: 4.8, end: 7.4 }];
    const totalS = 7.4 + 1.6;
    const rate = 24000;
    const voice = new Float32Array(Math.round(rate * 7.4)).map((_, i) => 0.2 * Math.sin((i / rate) * 2 * Math.PI * 220));
    const wav = encodeWav(voice, rate);
    const timeline = buildNewsTimeline(script, segments, totalS);
    const direction = [
      { move: "push_in" as const, cut: "punch" as const, pace: 2 as const },
      { move: "hold" as const, cut: "cut" as const, pace: 1 as const, graphic: { type: "points" as const, title: "What happened", items: ["A solar storm", "Lights far south"] } },
    ];
    const wants = [{ scene: "night sky aurora", seconds: 0, say: script.hook }, { scene: "night sky aurora", seconds: 0, say: script.lines[0]!.say }];
    const rounds: number[] = [];
    const review = async (frames: ReviewFrame[], round: number): Promise<VideoReview> => {
      rounds.push(round);
      expect(frames.map((f) => f.kind)).toEqual(["photo", "photo", "graphic"]);
      return round === 0
        ? { checked: true, scores: { hook: 5, clarity: 6, relevance: 5 }, weak: new Map([[0, "off_topic"], [1, "unreadable"]]), notes: ["shot 1 off topic"], costMicros: 1 }
        : { checked: true, scores: { hook: 8, clarity: 8, relevance: 8 }, weak: new Map(), notes: [], costMicros: 1 };
    };
    const common = { category: "science" as const, channelName: "", dateLabel: "", outlets: [] };
    const r = await renderNewsShort(1, timeline, common, wav, totalS, 240_000, { wants, segments, keys: {}, plan: { fetcher, download }, direction, review }, VIDEO_STYLES.explainer);
    expect(r.ok ? "" : r.error).toBe("");
    if (!r.ok) return;
    expect(rounds).toEqual([0, 1]);
    expect(r.graphics).toBe(1);
    expect(r.review).toMatchObject({ redone: 2, before: { hook: 5 }, scores: { hook: 8 } });
    // The off-topic first shot was replaced by the one picture the video did not use yet.
    expect(r.credits!.join(" ")).toContain("Third");
    expect(r.credits!.join(" ")).not.toContain("First");

    const weak = async (): Promise<VideoReview> => ({ checked: true, scores: { hook: 2, clarity: 3, relevance: 2 }, weak: new Map(), notes: [], costMicros: 0 });
    const bad = await renderNewsShort(1, timeline, common, wav, totalS, 240_000, { wants, segments, keys: {}, plan: { fetcher, download }, direction, review: weak }, VIDEO_STYLES.explainer);
    expect(bad.ok ? "" : bad.error).toMatch(/video review: it scored 2\.3\/10/);
    expect(PASS_SCORE).toBeGreaterThan(2.3);
    await fs.rm(dir, { recursive: true, force: true });
  }, 240_000);
});
