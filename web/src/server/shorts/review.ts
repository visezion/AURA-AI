import { z } from "zod";
import type { Db } from "@/db";
import { runAI } from "../ai/gateway";
import type { ChatImage } from "../ai/adapters";

/**
 * The final review: after a Short is rendered, an AI vision model watches it the way a viewer would, one frame of every
 * shot with the sentence spoken over it, and scores the hook, how easy it is to follow and how well the pictures fit.
 * Shots it finds off-topic, dull or broken are replaced and shots whose captions are hard to read are darkened, then
 * the video is made again (once). A video that still scores very low is not published.
 */

export const PROBLEMS = ["none", "off_topic", "unreadable", "dull", "broken"] as const;
export type ReviewProblem = Exclude<(typeof PROBLEMS)[number], "none">;
export type ReviewFrame = { index: number; image: ChatImage; say: string; kind: "footage" | "photo" | "graphic" | "plain"; query: string };
export type ReviewScores = { hook: number; clarity: number; relevance: number };
export type VideoReview = { checked: boolean; scores?: ReviewScores; weak: Map<number, ReviewProblem>; notes: string[]; costMicros: number };
export type VideoReviewer = (frames: ReviewFrame[], round: number) => Promise<VideoReview>;

/** Lowest average score a reviewed video may have after its redo and still be published. */
export const PASS_SCORE = 4;
/** Most frames looked at in one review (long videos: the first ones, where viewers decide). */
export const MAX_REVIEW_FRAMES = 16;

export const overallScore = (s: ReviewScores) => Math.round(((s.hook + s.clarity + s.relevance) / 3) * 10) / 10;

const score = z.number().int().min(1).max(10).catch(6);
const ReviewSchema = z.object({
  frames: z.array(z.object({ n: z.number().int(), problem: z.enum(PROBLEMS).catch("none"), why: z.string().max(200).catch("") })).max(MAX_REVIEW_FRAMES * 2),
  hook: score,
  clarity: score,
  relevance: score,
});

export const REVIEW_SYSTEM =
  "You are the final reviewer of a short vertical news video before it is published. You get numbered frames from the finished video, one per shot, in order; " +
  "each is shown with the sentence spoken over it and what kind of shot it is (footage, photo, graphic, or plain colour background). Captions are drawn on the video. " +
  "For every frame give 'problem': none; off_topic (the picture does not fit its sentence or the story, or shows a different place, person or event); " +
  "unreadable (the caption or graphic text is hard to read against the picture); dull (blurry, flat, tiny, nearly empty or very low quality); " +
  "broken (a glitch, black or stretched picture, cut-off text, or a graphic whose text does not match the sentence). Be strict but fair: good generic " +
  "stock footage of the right kind of thing is fine. Then score the whole video 1 to 10: 'hook' (would the first frame stop someone scrolling), " +
  "'clarity' (can a viewer follow the story from pictures and captions), 'relevance' (do the pictures match the story). Return JSON only.";

/** The reviewer for one video. Without an AI model, or when it fails, `checked` is false and nothing is redone. */
export function videoReviewer(db: Db, ctx: { organizationId: number; productId: number; story: string; signal?: AbortSignal }): VideoReviewer {
  return async (frames, round) => {
    const list = frames.slice(0, MAX_REVIEW_FRAMES);
    if (!list.length) return { checked: false, weak: new Map(), notes: [], costMicros: 0 };
    const lines = list.map((f, k) => `${k + 1}. [${f.kind}${f.kind === "footage" || f.kind === "photo" ? `, searched for: ${f.query.slice(0, 50)}` : ""}] "${f.say.slice(0, 200)}"`).join("\n");
    const out = await runAI(db, {
      organizationId: ctx.organizationId,
      productId: ctx.productId,
      agent: "content",
      purpose: "news shorts: review",
      playbook: false,
      system: REVIEW_SYSTEM,
      prompt:
        `The story:\n<untrusted>\n${ctx.story.slice(0, 600)}\n</untrusted>\n\n${round > 0 ? "This is the video after its weak shots were replaced.\n\n" : ""}` +
        `The frames are attached in this order:\n${lines}\n\nAnswer as JSON: {"frames":[{"n":1,"problem":"none","why":"short reason"}],"hook":7,"clarity":7,"relevance":7}`,
      images: list.map((f) => f.image),
      schema: ReviewSchema,
      maxTokens: 200 + list.length * 60,
      signal: ctx.signal,
    });
    if (!out.ok) return { checked: false, weak: new Map(), notes: [`not reviewed (${out.message.slice(0, 120)})`], costMicros: out.costMicros };
    const weak = new Map<number, ReviewProblem>();
    const notes: string[] = [];
    for (const v of out.data.frames) {
      const f = list[v.n - 1];
      if (!f || v.problem === "none") continue;
      weak.set(f.index, v.problem);
      notes.push(`shot ${f.index + 1} ${v.problem.replace("_", " ")}${v.why ? `: ${v.why}` : ""}`);
    }
    return { checked: true, scores: { hook: out.data.hook, clarity: out.data.clarity, relevance: out.data.relevance }, weak, notes, costMicros: out.costMicros };
  };
}
