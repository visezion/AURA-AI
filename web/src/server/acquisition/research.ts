import { eq, and } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db";
import { businesses, type Business, type ProspectBrief } from "@/db/schema";
import { runAI } from "../ai/gateway";
import { untrustedBlock } from "../ai/untrusted";
import { aiFallbackNote, aiIsDown, boundedList, boundedText } from "../agents/util";
import { normalizeForQuote } from "../intel/findings";
import { inspectSite, sameOriginLinks } from "./discover";
import { AI_CRITERIA, QualifySchema, capAiScores, evidenceQuality, statusFor, weightedScore } from "./qualify";
import { fetchSitePage, type SitePage } from "./web";

/**
 * Deeper research on one organisation before Aura sends it a proposal. Reads up to MAX_RESEARCH_PAGES pages of the
 * organisation's own website (robots.txt respected, SSRF-safe fetch, polite delay), then asks the model for a
 * structured brief. Every quote in the brief must appear word for word on the page it cites; points whose quote
 * cannot be found are dropped, so the proposal only builds on what the organisation said publicly.
 */

export const MAX_RESEARCH_PAGES = 8;
/** Research a business again after this many days (a successful brief). */
export const BRIEF_FRESH_DAYS = 30;
/** Retry after this many days when the last attempt found nothing usable. */
export const BRIEF_RETRY_DAYS = 7;

/** Page kinds worth reading, in priority order. One page per kind. */
export const PAGE_KINDS: { kind: string; re: RegExp }[] = [
  { kind: "offering", re: /\/(services?|solutions?|products?|platform|what-we-do|offerings?|features?)(\/|$)/i },
  { kind: "customers", re: /\/(customers?|clients?|case-stud(y|ies)|success-stories|portfolio|our-work|testimonials?)(\/|$)/i },
  { kind: "news", re: /\/(blog|news|press|newsroom|updates|insights|articles|stories)(\/|$)/i },
  { kind: "pricing", re: /\/(pricing|plans|packages)(\/|$)/i },
  { kind: "careers", re: /\/(careers?|jobs|join-us|work-with-us|hiring|vacancies)(\/|$)/i },
  { kind: "industries", re: /\/(industr(y|ies)|sectors?|who-we-serve|markets)(\/|$)/i },
  { kind: "about", re: /\/(about|about-us|company|team|mission|who-we-are)(\/|$)/i },
];

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });
const delayMs = () => Number(process.env.AURA_POLITE_DELAY_MS ?? 300);

const stripSlash = (u: string) => u.replace(/\/+$/, "");

/** Which further pages to read: one per kind, in priority order, skipping pages already read, assets and anchors. */
export function pickResearchLinks(links: string[], alreadyRead: string[], max: number): string[] {
  const seen = new Set(alreadyRead.map(stripSlash));
  const usable = [...new Set(links.map(stripSlash))].filter((l) => {
    if (seen.has(l)) return false;
    try {
      const u = new URL(l);
      return !/\.(pdf|jpe?g|png|gif|svg|webp|zip|mp4|mp3|docx?|xlsx?)$/i.test(u.pathname) && !/\/(login|signin|sign-in|cart|checkout|account|wp-admin)(\/|$)/i.test(u.pathname);
    } catch {
      return false;
    }
  });
  const out: string[] = [];
  for (const { re } of PAGE_KINDS) {
    if (out.length >= max) break;
    // Prefer the shortest matching path: the section index rather than one deep page.
    const hit = usable.filter((l) => re.test(new URL(l).pathname) && !out.includes(l)).sort((a, b) => new URL(a).pathname.length - new URL(b).pathname.length)[0];
    if (hit) out.push(hit);
  }
  return out;
}

/** The newest-looking post linked from a blog/news index: a deeper path under the index path. */
export function newestPostLink(index: SitePage, origin: string, alreadyRead: string[]): string | null {
  const base = stripSlash(new URL(index.url).pathname);
  if (!base) return null;
  const seen = new Set(alreadyRead.map(stripSlash));
  for (const l of sameOriginLinks(index, origin)) {
    const u = stripSlash(l);
    const path = new URL(u).pathname;
    if (!seen.has(u) && path.startsWith(`${base}/`) && path.length > base.length + 3 && !/\/(page|tag|category|author)\//i.test(path)) return u;
  }
  return null;
}

/** Reads the organisation's own site: the given starting pages (home/contact/about) plus up to MAX_RESEARCH_PAGES in total. */
export async function readSite(start: SitePage[], signal?: AbortSignal): Promise<SitePage[]> {
  const pages = [...start];
  if (!pages.length) return pages;
  const origin = new URL(pages[0]!.url).origin;
  const links = pages.flatMap((p) => sameOriginLinks(p, origin));
  const todo = pickResearchLinks(links, pages.map((p) => p.url), MAX_RESEARCH_PAGES - pages.length);
  for (const url of todo) {
    if (signal?.aborted || pages.length >= MAX_RESEARCH_PAGES) break;
    await sleep(delayMs(), signal);
    const p = await fetchSitePage(url, signal);
    if (!p || pages.some((x) => stripSlash(x.url) === stripSlash(p.url))) continue;
    pages.push(p);
    // A news index says little by itself: also read its newest post.
    if (PAGE_KINDS[2]!.re.test(new URL(p.url).pathname) && pages.length < MAX_RESEARCH_PAGES) {
      const post = newestPostLink(p, origin, pages.map((x) => x.url));
      if (post) {
        await sleep(delayMs(), signal);
        const pp = await fetchSitePage(post, signal);
        if (pp && !pages.some((x) => stripSlash(x.url) === stripSlash(pp.url))) pages.push(pp);
      }
    }
  }
  return pages;
}

const SIGNAL_KINDS = ["hiring", "growth", "launch", "challenge", "technology", "event", "other"] as const;
export const BriefSchema = z.object({
  summary: boundedText(400),
  audience: boundedText(240).default(""),
  offerings: boundedList(boundedText(120), 6).default([]),
  signals: boundedList(z.object({ kind: z.string(), detail: boundedText(240), quote: z.string().max(400) }), 6).default([]),
  painPoints: boundedList(z.object({ point: boundedText(240), quote: z.string().max(400) }), 5).default([]),
  fit: boundedText(500),
  angle: boundedText(300),
  nextStep: boundedText(200),
  /** Fresh scores for the AI criteria, from the fuller evidence. Capped by verified evidence before they are used. */
  scores: QualifySchema.pick({ relevance: true, need: true, intent: true, industry: true, value: true, conversion: true }).optional(),
});
export type BriefAnswer = z.infer<typeof BriefSchema>;

/** The page a quote appears on, word for word after normalisation, or null. */
export function quoteSource(quote: string, pages: Pick<SitePage, "url" | "text">[]): string | null {
  const q = normalizeForQuote(quote);
  if (q.length < 12) return null;
  return pages.find((p) => normalizeForQuote(p.text).includes(q))?.url ?? null;
}

/** Turns the model's answer into a stored brief, keeping only signals and pain points whose quote was found. */
export function verifyBrief(answer: BriefAnswer, pages: Pick<SitePage, "url" | "text">[]): ProspectBrief {
  const signals: ProspectBrief["signals"] = [];
  for (const s of answer.signals) {
    const url = quoteSource(s.quote, pages);
    if (!url) continue;
    const kind = (SIGNAL_KINDS as readonly string[]).includes(s.kind) ? (s.kind as ProspectBrief["signals"][number]["kind"]) : "other";
    signals.push({ kind, detail: s.detail, quote: s.quote.trim().slice(0, 300), url });
  }
  const painPoints: ProspectBrief["painPoints"] = [];
  for (const p of answer.painPoints) {
    const url = quoteSource(p.quote, pages);
    if (url) painPoints.push({ point: p.point, quote: p.quote.trim().slice(0, 300), url });
  }
  return {
    summary: answer.summary,
    audience: answer.audience,
    offerings: answer.offerings,
    signals,
    painPoints,
    fit: answer.fit,
    angle: answer.angle,
    nextStep: answer.nextStep,
    pages: pages.map((p) => p.url),
  };
}

/** True when the business needs (re)search now. */
export function needsResearch(b: Pick<Business, "brief" | "briefedAt">, now: Date): boolean {
  if (!b.briefedAt) return true;
  const days = (now.getTime() - b.briefedAt.getTime()) / 86_400_000;
  return days >= (b.brief ? BRIEF_FRESH_DAYS : BRIEF_RETRY_DAYS);
}

/** Every verified quote in a brief (for the "no invented numbers" check on drafts). */
export const briefQuotes = (brief: ProspectBrief | null | undefined): string =>
  brief ? [...brief.signals.map((s) => s.quote), ...brief.painPoints.map((p) => p.quote)].join(" ") : "";

/** The brief as model input for the proposal (only verified material). */
export function briefText(brief: ProspectBrief): string {
  return [
    `What they do: ${brief.summary}`,
    brief.audience && `Their customers: ${brief.audience}`,
    brief.offerings.length ? `Offerings: ${brief.offerings.join("; ")}` : "",
    brief.signals.length ? `Recent signals:\n${brief.signals.map((s) => `- (${s.kind}) ${s.detail} — "${s.quote}" (${s.url})`).join("\n")}` : "",
    brief.painPoints.length ? `Challenges they state:\n${brief.painPoints.map((p) => `- ${p.point} — "${p.quote}" (${p.url})`).join("\n")}` : "",
    `How the product fits: ${brief.fit}`,
    `Suggested angle: ${brief.angle}`,
    `Suggested next step: ${brief.nextStep}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** Most evidence quotes kept on a business after research (discovery keeps up to 3 of its own). */
export const MAX_EVIDENCE = 8;

type Evidence = Business["evidence"];
type Score = { value: number; reason: string };

/** Discovery evidence plus the brief's verified quotes, without duplicates. */
export function mergeEvidence(existing: Evidence, brief: ProspectBrief, at: Date): Evidence {
  const out = [...existing];
  const seen = new Set(existing.map((e) => normalizeForQuote(e.quote)));
  for (const q of [...brief.painPoints, ...brief.signals]) {
    const key = normalizeForQuote(q.quote);
    if (seen.has(key) || out.length >= MAX_EVIDENCE) continue;
    seen.add(key);
    out.push({ url: q.url, quote: q.quote, source: "website", date: at.toISOString() });
  }
  return out;
}

/**
 * Re-scores a business from the research: the same weights, caps and threshold as discovery (no verified quote
 * caps the AI criteria at 20; intent can never exceed evidence quality). Compliance and cost are unchanged.
 */
export function requalify(
  b: Pick<Business, "evidence" | "qualification" | "verification" | "status">,
  brief: ProspectBrief,
  scores: Record<(typeof AI_CRITERIA)[number], Score>,
  at: Date,
): { evidence: Evidence; qualification: Business["qualification"]; score: number; status: Business["status"] } {
  const evidence = mergeEvidence(b.evidence, brief, at);
  const ev = evidenceQuality(evidence, at);
  const quoteCount = evidence.filter((e) => e.quote.trim().length >= 12).length;
  const qualification: Business["qualification"] = {
    ...b.qualification,
    ...capAiScores(scores, ev.value, quoteCount),
    evidence: ev,
  };
  const score = weightedScore(qualification);
  return { evidence, qualification, score, status: statusFor(score, b.verification, b.status) };
}

export type ResearchOutcome = {
  brief: ProspectBrief | null;
  costMicros: number;
  usedAi: boolean;
  aiDown: boolean;
  note?: string;
  /** Set when the research re-scored the business. */
  rescored?: { from: number; to: number; status: Business["status"] };
};

/**
 * Researches one business and stores the result on it. Never throws for an unreachable site or a model failure:
 * it records the attempt (briefedAt) so the business is retried later, and the proposal falls back to the
 * evidence gathered at discovery.
 */
export async function researchBusiness(
  db: Db,
  ctx: { organizationId: number; productId: number; productBrief: string },
  b: Pick<Business, "id" | "name" | "website" | "industry" | "evidence" | "requirements" | "qualification" | "score" | "verification" | "status">,
  signal?: AbortSignal,
): Promise<ResearchOutcome> {
  const out: ResearchOutcome = { brief: null, costMicros: 0, usedAi: false, aiDown: false };
  let rescored: ReturnType<typeof requalify> | null = null;
  const site = b.website ? await inspectSite(b.website, signal) : null;
  const pages = site ? await readSite(site.pages, signal) : [];
  if (pages.length) {
    const siteText = pages.map((p) => `Page ${p.url}:\n${p.text.slice(0, 3000)}`).join("\n\n");
    const ai = await runAI(db, {
      organizationId: ctx.organizationId,
      productId: ctx.productId,
      agent: "sales",
      purpose: `prospect research ${b.name}`.slice(0, 80),
      system:
        "You research one organisation so a seller can write it a relevant, honest proposal. Use ONLY the pages given. " +
        "Summarise what they do and for whom, list their main offerings, and find signals (hiring, growth, launch, challenge, technology, event) and challenges they state themselves. " +
        "Every signal and challenge needs a quote copied word for word from the pages (at least 12 characters); leave it out if there is no such quote. Never invent facts, numbers or intent. " +
        "Then say concretely how the product could help them (fit), the angle a proposal should take, and one small next step to offer (for example a 15-minute call or a short tailored walkthrough). " +
        "Finally score relevance, need, intent (buying intent actually stated), industry, value and conversion from 0-100 with a one-sentence reason each, from everything given. Weak or indirect evidence means low scores; never invent demand or intent. " +
        'Reply as JSON {"summary","audience","offerings":[...],"signals":[{"kind","detail","quote"}],"painPoints":[{"point","quote"}],"fit","angle","nextStep","scores":{"relevance":{"value","reason"},"need":{...},"intent":{...},"industry":{...},"value":{...},"conversion":{...}}}.',
      prompt:
        `${untrustedBlock("product knowledge", ctx.productBrief)}\n\nOrganisation: ${b.name} (${b.industry || "industry unknown"}, ${b.website})\n` +
        (b.requirements ? `Why it looked relevant at discovery: ${b.requirements}\n` : "") +
        (b.evidence.length ? untrustedBlock("evidence found at discovery", b.evidence.map((e) => `- ${e.url}: "${e.quote}"`).join("\n")) + "\n" : "") +
        untrustedBlock(`${b.name} website`, siteText),
      schema: BriefSchema,
      maxTokens: 1800,
      temperature: 0.2,
      signal,
    });
    out.costMicros += ai.costMicros;
    if (ai.ok) {
      out.usedAi = true;
      // runAI validates against the schema; parse again so a malformed answer can never reach the database.
      const parsed = BriefSchema.safeParse(ai.data);
      if (parsed.success) {
        out.brief = verifyBrief(parsed.data, pages);
        if (parsed.data.scores) rescored = requalify(b, out.brief, parsed.data.scores, new Date());
      } else out.note = `${b.name}: research answer was not usable.`;
    } else {
      out.aiDown = aiIsDown(ai);
      out.note = aiFallbackNote(ai);
      if (out.aiDown) return out; // do not mark as researched: try again when the model is back
    }
  } else {
    out.note = `${b.name}: website could not be read for research.`;
  }
  await db
    .update(businesses)
    .set({
      brief: out.brief,
      briefedAt: new Date(),
      updatedAt: new Date(),
      ...(rescored ? { evidence: rescored.evidence, qualification: rescored.qualification, score: rescored.score, status: rescored.status } : {}),
    })
    .where(and(eq(businesses.id, b.id), eq(businesses.organizationId, ctx.organizationId)));
  if (rescored) out.rescored = { from: b.score, to: rescored.score, status: rescored.status };
  return out;
}
