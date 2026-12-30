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
import { fetchSitePage, fetchSitemapUrls, type SitePage } from "./web";

/**
 * Deeper research on one organisation before Aura sends it a proposal. Reads up to MAX_RESEARCH_PAGES pages of the
 * organisation's own website (robots.txt respected, SSRF-safe fetch, polite delay), then asks the model for a
 * structured brief. Every quote in the brief must appear word for word on the page it cites; points whose quote
 * cannot be found are dropped, so the proposal only builds on what the organisation said publicly.
 */

export const MAX_RESEARCH_PAGES = 10;
/** Of those, up to this many are chosen because their link mentions what the product is about (see productTerms). */
export const NEED_PAGES = 3;
/** Research a business again after this many days (a successful brief). */
export const BRIEF_FRESH_DAYS = 30;
/** Retry after this many days when the last attempt found nothing usable. */
export const BRIEF_RETRY_DAYS = 7;
/**
 * Version of the research method, stored on each brief. Briefs from an older method are redone at the next run, so a
 * better method reaches the businesses already researched instead of waiting 30 days.
 */
export const RESEARCH_METHOD = 2;
/** Need and intent stay at or below this unless a verified quote mentions what the product is about. */
export const OFF_TOPIC_CAP = 40;

const GENERIC_TERMS = new Set(
  "the and for with your our you its it use used using no not new real all any can will from into this that their they are was were has have had who what when where how why more most less only also just very about after before over under than then there here each other some such these those many much one two three first last best free plan plans online web app apps site website http https www com org net pdf zip html home page pages team teams people players user users customer customers business businesses company companies product products service services software tool tools data file files system systems world life story stories city cities coming soon version versions individuals small large".split(
    " ",
  ),
);

const TopicsSchema = z.object({ terms: boundedList(boundedText(40), 15) });

/**
 * The topics research looks for, for one product: the names and acronyms in its own description (productTerms), plus
 * up to 15 the model suggests from the product knowledge (tools it replaces, file formats, project words such as
 * "email migration"). One small AI call per planner run; without the model the description terms are used alone.
 */
export async function researchTopics(
  db: Db,
  ctx: { organizationId: number; productId: number; productBrief: string },
  product: { name: string; tagline?: string | null; description?: string | null; audience?: string | null },
  signal?: AbortSignal,
): Promise<{ terms: string[]; costMicros: number }> {
  const base = productTerms(product);
  const ai = await runAI(db, {
    organizationId: ctx.organizationId,
    productId: ctx.productId,
    agent: "sales",
    purpose: "prospect research topics",
    system:
      "You help a seller find organisations that really need a product. List up to 15 short words or phrases (1 to 3 words, lowercase) that, when they appear on an organisation's own website " +
      "(IT help pages, job openings, news, policies, project pages), are evidence that it has the problem the product solves or uses or plans the tools involved. " +
      'Prefer concrete tool names, file formats, platforms and project words (for example "email migration"); avoid generic words such as software, business or solution. Reply as JSON {"terms":[...]}.',
    prompt: untrustedBlock("product knowledge", ctx.productBrief),
    schema: TopicsSchema,
    maxTokens: 300,
    temperature: 0.1,
    signal,
  });
  const parsed = ai.ok ? TopicsSchema.safeParse(ai.data) : null;
  const own = product.name.toLowerCase();
  const extra = parsed?.success
    ? parsed.data.terms.map((t) => t.toLowerCase().replace(/\s+/g, " ").trim()).filter((t) => t.length >= 3 && t.length <= 40 && !GENERIC_TERMS.has(t) && t !== own)
    : [];
  return { terms: [...new Set([...base, ...extra])].slice(0, 20), costMicros: ai.costMicros };
}

/**
 * Words that point at the problem a product solves, from its own description: the tools, formats and platforms it
 * names (capitalised names and acronyms such as Outlook, Thunderbird, PST, Linux). Used to find the pages of an
 * organisation's site that can show a real need, and to check that high scores rest on on-topic quotes.
 */
export function productTerms(p: { name: string; tagline?: string | null; description?: string | null; audience?: string | null }): string[] {
  const own = new Set(
    p.name
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean),
  );
  const text = [p.tagline, p.description, p.audience].filter(Boolean).join(" ").replace(/https?:\/\/\S+|\S+\.(com|org|net|io|app)\b/gi, " ");
  const out: string[] = [];
  for (const m of text.matchAll(/\b([A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)*|[A-Z]{2,6}[0-9]?)\b/g)) {
    const t = m[1]!.toLowerCase();
    if (t.length < 3 || own.has(t) || GENERIC_TERMS.has(t) || out.includes(t)) continue;
    out.push(t);
    if (out.length >= 15) break;
  }
  return out;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Whole-word match for short terms (pst, ost), substring for longer phrases; case-insensitive. */
export function termRegex(term: string, flags = "i"): RegExp {
  const t = escapeRe(term.trim());
  return term.trim().length <= 4 ? new RegExp(`(^|[^a-z0-9])${t}($|[^a-z0-9])`, flags) : new RegExp(t, flags);
}
/** How many of the terms appear in the text. */
export function termHits(text: string, terms: string[]): number {
  return terms.reduce((n, t) => n + (t.trim() && termRegex(t).test(text) ? 1 : 0), 0);
}

/** Same-origin links of a page with their visible text (the text often names the topic better than the address). */
export function linksWithText(page: Pick<SitePage, "url" | "html">, origin: string): { url: string; text: string }[] {
  const out: { url: string; text: string }[] = [];
  for (const m of page.html.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]{0,400}?)<\/a>/gi)) {
    try {
      const u = new URL(m[1]!, page.url);
      if (u.origin === origin) out.push({ url: u.toString(), text: m[2]!.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) });
    } catch {
      // ignore unparsable links
    }
  }
  return out;
}

const usableLink = (l: string) => {
  try {
    const u = new URL(l);
    return !/\.(pdf|jpe?g|png|gif|svg|webp|zip|mp4|mp3|docx?|xlsx?|xml)$/i.test(u.pathname) && !/\/(login|signin|sign-in|cart|checkout|account|wp-admin|tag|category|author)(\/|$)/i.test(u.pathname);
  } catch {
    return false;
  }
};

/** The links most about the product's topics (address hits count double), skipping pages already read. */
export function pickNeedLinks(links: { url: string; text: string }[], terms: string[], alreadyRead: string[], max: number): string[] {
  if (!terms.length || max <= 0) return [];
  const seen = new Set(alreadyRead.map(stripSlash));
  const scored = new Map<string, number>();
  for (const l of links) {
    const url = stripSlash(l.url);
    if (seen.has(url) || !usableLink(url)) continue;
    const path = decodeURIComponent(new URL(url).pathname).replace(/[-_/.+]+/g, " ");
    const score = termHits(path, terms) * 2 + termHits(l.text, terms);
    if (score > 0) scored.set(url, Math.max(scored.get(url) ?? 0, score));
  }
  return [...scored.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)
    .slice(0, max)
    .map(([u]) => u);
}

/**
 * The part of a page worth giving the model: its start plus the passages around the product's topics, up to `max`
 * characters. A long page would otherwise be cut before the paragraph that matters. Every passage is a verbatim slice,
 * so quotes taken from it still match the page.
 */
export function focusText(text: string, terms: string[], max = 3000): string {
  if (text.length <= max || !terms.length) return text.slice(0, max);
  const head = Math.min(800, Math.floor(max / 3));
  const windows: [number, number][] = [];
  for (const t of terms) {
    if (!t.trim()) continue;
    const re = termRegex(t, "gi");
    let m: RegExpExecArray | null;
    let n = 0;
    while ((m = re.exec(text)) && n++ < 3) windows.push([Math.max(head, m.index - 350), Math.min(text.length, m.index + 350)]);
  }
  if (!windows.length) return text.slice(0, max);
  windows.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const w of windows) {
    const last = merged[merged.length - 1];
    if (last && w[0] <= last[1]) last[1] = Math.max(last[1], w[1]);
    else merged.push([...w]);
  }
  let out = text.slice(0, head);
  for (const [a, b] of merged) {
    if (a >= b) continue;
    const piece = ` … ${text.slice(a, b)}`;
    if (out.length + piece.length > max) {
      out += piece.slice(0, Math.max(0, max - out.length));
      break;
    }
    out += piece;
  }
  return out;
}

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

/**
 * Reads the organisation's own site: the given starting pages (home/contact/about), then up to NEED_PAGES pages whose
 * link or address mentions the product's topics (from the links read so far, else from the sitemap), then one page per
 * useful kind, up to MAX_RESEARCH_PAGES in total.
 */
export async function readSite(start: SitePage[], signal?: AbortSignal, terms: string[] = []): Promise<SitePage[]> {
  const pages = [...start];
  if (!pages.length) return pages;
  const origin = new URL(pages[0]!.url).origin;
  const read = () => pages.map((p) => p.url);
  if (terms.length) {
    let need = pickNeedLinks(pages.flatMap((p) => linksWithText(p, origin)), terms, read(), NEED_PAGES);
    if (need.length < NEED_PAGES && !signal?.aborted) {
      const fromSitemap = (await fetchSitemapUrls(origin, signal)).map((url) => ({ url, text: "" }));
      need = [...need, ...pickNeedLinks(fromSitemap, terms, [...read(), ...need], NEED_PAGES - need.length)];
    }
    for (const url of need) {
      if (signal?.aborted || pages.length >= MAX_RESEARCH_PAGES) break;
      await sleep(delayMs(), signal);
      const p = await fetchSitePage(url, signal);
      if (p && !pages.some((x) => stripSlash(x.url) === stripSlash(p.url))) pages.push(p);
    }
  }
  const links = pages.flatMap((p) => sameOriginLinks(p, origin));
  const todo = pickResearchLinks(links, read(), MAX_RESEARCH_PAGES - pages.length);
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
    method: RESEARCH_METHOD,
  };
}

/**
 * True when the business needs (re)search now: never researched, a brief from an older method, or due again.
 * Attempts that found nothing carry no brief and are simply retried after BRIEF_RETRY_DAYS.
 */
export function needsResearch(b: Pick<Business, "brief" | "briefedAt">, now: Date): boolean {
  if (!b.briefedAt) return true;
  if (b.brief && (b.brief.method ?? 1) < RESEARCH_METHOD) return true;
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
 * With the product's topics given, need and intent above OFF_TOPIC_CAP also need a verified quote that mentions one
 * of them: a general description of the organisation is not evidence that it needs this product.
 */
export function requalify(
  b: Pick<Business, "evidence" | "qualification" | "verification" | "status">,
  brief: ProspectBrief,
  scores: Record<(typeof AI_CRITERIA)[number], Score>,
  at: Date,
  terms: string[] = [],
): { evidence: Evidence; qualification: Business["qualification"]; score: number; status: Business["status"] } {
  const evidence = mergeEvidence(b.evidence, brief, at);
  const ev = evidenceQuality(evidence, at);
  const quoteCount = evidence.filter((e) => e.quote.trim().length >= 12).length;
  const capped = capAiScores(scores, ev.value, quoteCount);
  const quotes = [...evidence.map((e) => e.quote), ...brief.signals.map((s) => s.quote), ...brief.painPoints.map((p) => p.quote)];
  if (terms.length && !quotes.some((q) => termHits(q, terms) > 0)) {
    for (const k of ["need", "intent"] as const) {
      if (capped[k].value > OFF_TOPIC_CAP) capped[k] = { value: OFF_TOPIC_CAP, reason: `${capped[k].reason} (Held at ${OFF_TOPIC_CAP}: no verified quote mentions the product's topics.)`.slice(0, 300) };
    }
  }
  const qualification: Business["qualification"] = {
    ...b.qualification,
    ...capped,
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
  ctx: { organizationId: number; productId: number; productBrief: string; terms?: string[] },
  b: Pick<Business, "id" | "name" | "website" | "industry" | "evidence" | "requirements" | "qualification" | "score" | "verification" | "status">,
  signal?: AbortSignal,
): Promise<ResearchOutcome> {
  const out: ResearchOutcome = { brief: null, costMicros: 0, usedAi: false, aiDown: false };
  const terms = (ctx.terms ?? []).filter((t) => t.trim().length >= 3).slice(0, 20);
  let rescored: ReturnType<typeof requalify> | null = null;
  const site = b.website ? await inspectSite(b.website, signal) : null;
  const pages = site ? await readSite(site.pages, signal, terms) : [];
  if (pages.length) {
    // Pages that mention the product's topics go first, with the passages around those mentions.
    const ordered = terms.length ? [...pages].sort((x, y) => termHits(y.text, terms) - termHits(x.text, terms)) : pages;
    const siteText = ordered.map((p) => `Page ${p.url}:\n${focusText(p.text, terms, 3000)}`).join("\n\n");
    const topics = terms.length
      ? `Topics that would show this organisation has the problem the product solves, or uses or plans the tools involved: ${terms.join(", ")}.\n`
      : "";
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
        "Look especially for passages about the topics listed with the product (pages that mention them come first): they are the strongest evidence of need. " +
        "Finally score relevance, need, intent, industry, value and conversion from 0-100 with a one-sentence reason each, from everything given. " +
        "Intent means a stated, current plan, project or decision connected to the problem the product solves (for example a migration under way, a move away from a tool the product replaces, a policy to adopt this kind of software, or a job opening for this work); explicit purchase statements are rare, so a quoted current project counts. " +
        "A general description of the organisation is not intent. Weak or indirect evidence means low scores; never invent demand or intent. " +
        'Reply as JSON {"summary","audience","offerings":[...],"signals":[{"kind","detail","quote"}],"painPoints":[{"point","quote"}],"fit","angle","nextStep","scores":{"relevance":{"value","reason"},"need":{...},"intent":{...},"industry":{...},"value":{...},"conversion":{...}}}.',
      prompt:
        `${untrustedBlock("product knowledge", ctx.productBrief)}\n\n${topics}Organisation: ${b.name} (${b.industry || "industry unknown"}, ${b.website})\n` +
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
        if (parsed.data.scores) rescored = requalify(b, out.brief, parsed.data.scores, new Date(), terms);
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
