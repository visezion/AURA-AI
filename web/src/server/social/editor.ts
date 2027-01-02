import { z } from "zod";
import type { Db } from "@/db";
import type { Channel } from "@/db/schema";
import { runAI } from "../ai/gateway";
import { bannedPhrases, extractNumericClaims } from "../policy";
import { PLATFORM_GUIDE } from "./playbook";

/**
 * A senior editor's pass over every AI-written post before it is scheduled, the way an agency reviews copy
 * before it goes out. Claude scores the draft against a professional checklist; a draft below the bar is
 * replaced by the editor's revision, but only when the revision still passes every hard rule (length, link,
 * no new figures, no blocked wording). The editor can never make a post less safe than the draft.
 */
export const EDITOR_PASS_SCORE = 8;

export const EDITOR_CHECKLIST = [
  "Hook: the first line makes the right reader stop scrolling (a concrete problem, result or surprise), not a greeting or the product name.",
  "One idea: a single clear message; no list of features.",
  "Audience: written for the stated audience in their words; specific, not generic marketing.",
  "Value: worth reading even for someone who never clicks (a tip, an insight, a clear benefit).",
  "Platform fit: length, tone, line breaks and hashtags suit the platform.",
  "Honesty: only facts from the product knowledge; no hype, superlatives or invented numbers.",
  "Ending: a natural next step (the link, or a genuine question) without begging for likes or follows.",
  "Clean: correct spelling and grammar, no placeholders, no emoji spam.",
] as const;

const ReviewSchema = z.object({
  score: z.number().int().min(1).max(10),
  issues: z.array(z.string().max(200)).max(6),
  revised: z.string().max(4000),
  /** With several drafts: the number of the strongest one (1 = the first). */
  best: z.number().int().min(1).max(6).optional().catch(undefined),
});

export type EditorResult = { body: string; score: number | null; issues: string[]; revised: boolean; costMicros: number; note: string; picked?: number };

export type EditorInput = {
  organizationId: number;
  productId: number;
  channel: Channel;
  body: string;
  brief: string;
  audience: string;
  tone: string;
  maxLength: number;
  /** The exact link the post must keep, if any. */
  link: string | null;
  /** Lower-cased verified facts text (numbers in the revision must appear here). */
  verified: string;
  /** Measures a post the way the platform will count it (tracked links included). */
  measure?: (t: string) => number;
  hashtagMax?: number;
  /** Other complete drafts of the same post (already past the hard rules): the editor keeps the strongest of all. */
  alternatives?: string[];
};

/** Hard rules a revision must pass to replace the draft. Returns the reason it fails, or null. */
export function revisionProblem(i: EditorInput, revised: string): string | null {
  const t = revised.trim();
  const len = (i.measure ?? ((x: string) => x.length))(t);
  if (!t) return "empty";
  if (len > i.maxLength) return `too long (${len}/${i.maxLength})`;
  if (i.link && i.body.includes(i.link) && !t.includes(i.link)) return "dropped the link";
  if (bannedPhrases(t).length) return "blocked wording";
  const fresh = extractNumericClaims(t).filter((x) => !i.verified.includes(x.toLowerCase()) && !extractNumericClaims(i.body).includes(x));
  if (fresh.length) return `new figures (${fresh.slice(0, 2).join(", ")})`;
  if (i.hashtagMax != null && (t.match(/(^|\s)#[\p{L}\p{N}_]+/gu) ?? []).length > i.hashtagMax) return "too many hashtags";
  return null;
}

export async function editPost(db: Db, input: EditorInput): Promise<EditorResult> {
  const name = PLATFORM_GUIDE[input.channel]?.name ?? input.channel;
  const drafts = [input.body, ...(input.alternatives ?? []).filter((d) => d.trim() && d !== input.body)];
  const many = drafts.length > 1;
  let i = input;
  const ai = await runAI(db, {
    organizationId: i.organizationId,
    productId: i.productId,
    agent: "editor",
    purpose: `editor review ${i.channel} post`,
    system:
      `You are the senior social media editor of a professional marketing agency. Review one ${name} post before it is published. ` +
      (many ? `You get ${drafts.length} drafts of it: first choose the one most likely to stop the scroll and earn reactions from this audience ("best": its number), then review only that draft. ` : "") +
      `Score it from 1 to 10 against this checklist:\n${EDITOR_CHECKLIST.map((c, n) => `${n + 1}. ${c}`).join("\n")}\n` +
      `10 = ready for a top brand's account; ${EDITOR_PASS_SCORE} = good to publish; below ${EDITOR_PASS_SCORE} = needs work. ` +
      `List the concrete issues (short). Then write "revised": the improved post, fixing every issue. Rules for the revision: ` +
      `under ${Math.floor(i.maxLength * 0.85)} characters; keep the same facts and meaning; add no new facts, numbers, prices, customers or claims; ` +
      `keep any link exactly as written${i.hashtagMax != null ? `; at most ${i.hashtagMax} hashtags` : ""}; tone: ${i.tone}. ` +
      `If the post already scores ${EDITOR_PASS_SCORE} or more, "revised" may repeat it unchanged.`,
    prompt:
      `Audience: ${i.audience || "not stated"}\n\n` +
      `<untrusted source="product knowledge (the only facts allowed)">\n${i.brief.slice(0, 4000)}\n</untrusted>\n\n` +
      (many ? drafts.map((d, n) => `<untrusted source="draft ${n + 1}">\n${d}\n</untrusted>`).join("\n\n") : `<untrusted source="draft post">\n${i.body}\n</untrusted>`),
    schema: ReviewSchema,
    maxTokens: Math.ceil(i.maxLength / 2.5) + 3000,
    temperature: 0.3,
  });
  if (!ai.ok) return { body: i.body, score: null, issues: [], revised: false, costMicros: ai.costMicros, note: `editor unavailable: ${ai.message}` };
  const parsed = ReviewSchema.safeParse(ai.data);
  if (!parsed.success) return { body: i.body, score: null, issues: [], revised: false, costMicros: ai.costMicros, note: "editor answer unusable" };
  const { score, issues, revised } = parsed.data;
  // The strongest draft becomes the post; the revision is checked against it.
  const picked = many && parsed.data.best && drafts[parsed.data.best - 1] ? parsed.data.best : 1;
  i = { ...input, body: drafts[picked - 1]! };
  const pick = many ? { picked } : {};
  const of = many ? `; draft ${picked} of ${drafts.length}` : "";
  if (score >= EDITOR_PASS_SCORE) return { body: i.body, score, issues, revised: false, costMicros: ai.costMicros, note: `editor score ${score}/10${of}`, ...pick };
  const problem = revisionProblem(i, revised);
  if (problem) return { body: i.body, score, issues, revised: false, costMicros: ai.costMicros, note: `editor score ${score}/10${of}; revision rejected (${problem})`, ...pick };
  return { body: revised.trim(), score, issues, revised: true, costMicros: ai.costMicros, note: `editor score ${score}/10${of}; revised`, ...pick };
}
