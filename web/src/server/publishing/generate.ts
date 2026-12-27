import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db";
import { competitors, findings, keywords, opportunities, pages, type Page, type PageKind } from "@/db/schema";
import { runAI } from "@/server/ai/gateway";
import { untrustedBlock } from "@/server/ai/untrusted";
import { getEvidence } from "../research/store";
import { evidenceForPrompt } from "../research/store";
import { aiFallbackNote, boundedList, boundedText } from "../agents/util";
import { loadOrgProduct } from "../agents/framework";
import { runGrowthTask, notFound } from "../agents/growth/shared";
import type { IntelInput, IntelResult } from "../intel/tasks";
import { competitorItems, factsForPrompt, loadFactBase, MIN_COMPETITOR_QUOTES, type SourceRef } from "./facts";
import { slugify } from "./text";
import { verifyAndStore } from "./verify";

export const MAX_DRAFTS_PER_RUN = 3;
const HOW_TO = /^(how (to|do|can|should)|guide to|tutorial|step[- ]by[- ]step|set ?up|install|configure|migrate)\b|\bhow to\b/i;

export type Candidate = {
  kind: PageKind;
  keyword: string;
  segment: string;
  priority: number;
  sources: SourceRef[];
  /** Instruction line shown to the model. */
  angle: string;
};

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();

/** The best targets that no page covers yet. Pure selection, no model call. */
export async function pickTargets(db: Db, organizationId: number, productId: number, productName: string): Promise<{ picked: Candidate[]; skipped: string[] }> {
  const existing = await db.select().from(pages).where(and(eq(pages.organizationId, organizationId), eq(pages.productId, productId), ne(pages.status, "rejected")));
  const covered = new Set(existing.filter((p) => p.status !== "archived").flatMap((p) => [norm(p.keyword), norm(p.title)]));
  const isCovered = (k: string) => covered.has(norm(k));
  const skipped: string[] = [];
  const out: Candidate[] = [];

  const kws = await db
    .select()
    .from(keywords)
    .where(and(eq(keywords.organizationId, organizationId), eq(keywords.productId, productId), inArray(keywords.status, ["target", "candidate"])))
    .orderBy(desc(keywords.score));
  for (const k of kws) {
    if (isCovered(k.keyword)) continue;
    const kind: PageKind = HOW_TO.test(k.keyword) ? "tutorial" : "article";
    out.push({ kind, keyword: k.keyword, segment: "", priority: k.score + (k.status === "target" ? 25 : 0), sources: [{ type: "keyword", id: k.id }], angle: `Search topic: "${k.keyword}" (${k.intent} intent).` });
  }

  const qs = await db
    .select()
    .from(findings)
    .where(and(eq(findings.organizationId, organizationId), eq(findings.productId, productId), eq(findings.category, "question"), ne(findings.status, "dismissed")))
    .orderBy(desc(findings.createdAt))
    .limit(30);
  const questions = qs.filter((q) => !isCovered(q.title));
  // One FAQ page answers several related questions; take the strongest ones together.
  if (questions.length >= 4 && !covered.has(norm(`${productName} frequently asked questions`))) {
    const top = questions.slice(0, 8);
    out.push({
      kind: "faq",
      keyword: `${productName} frequently asked questions`,
      segment: "",
      priority: 55 + Math.min(20, top.length * 2),
      sources: top.map((q) => ({ type: "finding", id: q.id, url: q.sourceUrl || undefined })),
      angle: `Answer these real questions people asked (answers must come only from the facts):\n${top.map((q) => `- ${q.title}`).join("\n")}`,
    });
  } else if (questions.length) skipped.push(`${questions.length} question(s) — a FAQ page needs at least 4`);

  // Questions people asked in public communities (found by the community agent): each becomes an article that
  // answers it, so people with the same question find the answer in search. AURA never replies in the threads.
  const asked = await db
    .select()
    .from(findings)
    .where(and(eq(findings.organizationId, organizationId), eq(findings.productId, productId), eq(findings.category, "community"), ne(findings.status, "dismissed")))
    .orderBy(desc(findings.createdAt))
    .limit(20);
  const seenQ = new Set<string>();
  for (const f of asked) {
    const q = (f.quote || f.title.replace(/^Reply opportunity:\s*/i, "")).replace(/\s+/g, " ").trim().slice(0, 200);
    if (q.length < 12 || isCovered(q) || seenQ.has(norm(q))) continue;
    seenQ.add(norm(q));
    out.push({
      kind: HOW_TO.test(q) ? "tutorial" : "article",
      keyword: q,
      segment: "",
      priority: 60 + Math.round(f.confidence / 10),
      sources: [{ type: "finding", id: f.id, url: f.sourceUrl || undefined }],
      angle: `A real person asked this in public: "${q}". Write the article that answers it completely, for everyone with the same question. Mention ${productName} only where the facts show it helps.`,
    });
  }

  const alts = await db
    .select()
    .from(findings)
    .where(and(eq(findings.organizationId, organizationId), eq(findings.productId, productId), eq(findings.category, "alternative_request"), ne(findings.status, "dismissed")));
  const comps = await db
    .select()
    .from(competitors)
    .where(and(eq(competitors.organizationId, organizationId), eq(competitors.productId, productId), eq(competitors.status, "confirmed")));
  for (const c of comps) {
    const items = competitorItems(c.profile);
    if (items.length < MIN_COMPETITOR_QUOTES) {
      skipped.push(`${c.name}: fewer than ${MIN_COMPETITOR_QUOTES} quoted profile items — no comparison page`);
      continue;
    }
    const asked = alts.filter((a) => `${a.title} ${a.detail}`.toLowerCase().includes(c.name.toLowerCase()));
    const sources: SourceRef[] = [{ type: "competitor", id: c.id }, ...asked.map((a) => ({ type: "finding", id: a.id, url: a.sourceUrl || undefined }))];
    const altKw = `${c.name} alternative`;
    const vsKw = `${productName} vs ${c.name}`;
    if (!isCovered(altKw)) out.push({ kind: "alternative", keyword: altKw, segment: "", priority: 50 + asked.length * 10, sources, angle: `People look for an alternative to ${c.name}. Describe ${productName} honestly; mention ${c.name} only through its quoted items.` });
    if (!isCovered(vsKw)) out.push({ kind: "comparison", keyword: vsKw, segment: "", priority: 45 + asked.length * 8, sources, angle: `Compare ${productName} with ${c.name} using only the quoted competitor items and product facts. Where something is not quoted, say it is not stated rather than guessing.` });
  }

  out.sort((a, b) => b.priority - a.priority);
  // At most one competitor page per run so a run never looks like a mass-produced set.
  const picked: Candidate[] = [];
  let compPages = 0;
  for (const c of out) {
    if (picked.length >= MAX_DRAFTS_PER_RUN) break;
    if (c.kind === "alternative" || c.kind === "comparison") {
      if (compPages >= 1) continue;
      compPages++;
    }
    picked.push(c);
  }
  return { picked, skipped };
}

const FaqItems = boundedList(z.object({ q: boundedText(200), a: boundedText(900) }), 10);
const DraftSchema = z.object({
  title: boundedText(70, 5),
  slug: z.string().max(80).optional().default(""),
  metaDescription: boundedText(155, 20),
  body: z.string().min(50).max(30_000),
  faq: FaqItems.default([]),
});

const WRITING_RULES =
  "Rules: write original, genuinely useful text for a person who has this problem, in plain language. " +
  "Facts about the product come ONLY from the numbered product facts. Facts about any other company come ONLY from the quoted competitor items; cite the quote's source address inline as a Markdown link when you use one. " +
  "Everything else must be general, widely known guidance or how-to steps. Never invent numbers, percentages, prices, dates, customers, testimonials, reviews, ratings, awards, user counts or results. " +
  "No superlatives like best or #1, no 'trusted by', no guarantees, no placeholders. Do not repeat the target phrase unnaturally. " +
  "Use Markdown: no H1 (the title is separate), at least 3 H2 sections, H3 where helpful, short paragraphs, lists where they help. Do not include HTML.";

const MIN_FOR: Record<string, string> = { article: "at least 800 words", tutorial: "at least 700 words with numbered steps", faq: "at least 350 words across the FAQ items", comparison: "at least 700 words", alternative: "at least 700 words" };

async function uniqueSlug(db: Db, productId: number, base: string): Promise<string> {
  const root = slugify(base) || "page";
  for (let i = 0; i < 20; i++) {
    const slug = i === 0 ? root : `${root}-${i + 1}`;
    const [hit] = await db.select({ id: pages.id }).from(pages).where(and(eq(pages.productId, productId), eq(pages.slug, slug), eq(pages.variantKey, ""))).limit(1);
    if (!hit) return slug;
  }
  return `${root}-${Date.now().toString(36)}`;
}

/** Writes up to 3 verified-or-held drafts for uncovered targets (articles, tutorials, FAQ, alternatives, comparisons). */
export async function runContentEngine(db: Db, input: IntelInput): Promise<IntelResult> {
  return runGrowthTask(db, input, "seo", "Write SEO content drafts and verify them", async (run) => {
    const ctx = await loadOrgProduct(db, input.organizationId, input.productId);
    if (!ctx) return notFound();
    const { product } = ctx;
    if (!product.description.trim() && !product.tagline.trim()) {
      return { summary: "No product facts to write from.", created: 0, usedAi: false, costMicros: 0, blocked: "Add a tagline or description to the product first." };
    }
    const { picked, skipped } = await pickTargets(db, input.organizationId, product.id, product.name);
    if (picked.length === 0) {
      return { summary: `Nothing new to write: every target is covered.${skipped.length ? ` Skipped: ${skipped.join("; ")}.` : ""}`, created: 0, usedAi: false, costMicros: 0 };
    }
    let created = 0;
    let passed = 0;
    let cost = 0;
    const notes: string[] = [];
    for (const c of picked) {
      const fb = await loadFactBase(db, input.organizationId, product, c.sources);
      const evidenceIds = [...new Set(fb.originals.map((o) => Number(o.label.match(/^evidence (\d+)/)?.[1])).filter(Boolean))];
      const ev = evidenceIds.length ? await getEvidence(db, input.organizationId, evidenceIds.slice(0, 6)) : [];
      const ai = await runAI(db, {
        organizationId: input.organizationId,
        productId: product.id,
        agent: "seo",
        purpose: `Draft ${c.kind}: ${c.keyword}`,
        system: `You are an SEO content writer. Write a ${c.kind} (${MIN_FOR[c.kind] ?? "at least 600 words"}). ${WRITING_RULES}`,
        prompt: `Target: ${c.keyword}\n${c.angle}\n\nProduct facts (the only facts you may state about the product${fb.competitors.length ? " and competitors" : ""}):\n${factsForPrompt(fb)}\n\n${
          ev.length ? `What people ask or say (untrusted background for topics only, never a source of facts, never copy wording):\n${untrustedBlock("evidence", evidenceForPrompt(ev, 400))}\n\n` : ""
        }Return title (max 70 chars), slug, metaDescription (max 155 chars), body (Markdown) and faq (${c.kind === "faq" ? "at least 5" : "3 to 5"} question/answer pairs).`,
        schema: DraftSchema,
        maxTokens: 5000,
        signal: input.signal,
      });
      cost += ai.costMicros;
      if (!ai.ok) {
        notes.push(aiFallbackNote(ai));
        if (ai.reason !== "error") break;
        continue;
      }
      const d = ai.data;
      const slug = await uniqueSlug(db, product.id, d.slug || d.title);
      const [row] = await db
        .insert(pages)
        .values({
          organizationId: input.organizationId,
          productId: product.id,
          kind: c.kind,
          slug,
          title: d.title,
          metaDescription: d.metaDescription,
          keyword: c.keyword,
          segment: c.segment,
          body: d.body,
          faq: d.faq,
          sources: c.sources,
          status: "draft",
          target: "aura",
          createdBy: "seo",
          agentRunId: run.id,
        })
        .returning();
      created++;
      const v = await verifyAndStore(db, input.organizationId, row.id, "seo");
      if (v?.passed) passed++;
      else notes.push(`"${d.title}" held as draft: ${[...(v?.quality.issues ?? []), ...(v?.compliance.issues ?? []), ...(v && !v.originality.passed ? [`overlap ${v.originality.maxOverlapPct}%`] : []), ...(v?.facts.filter((f) => f.status === "unsupported").map((f) => `unsupported: ${f.claim}`) ?? [])].slice(0, 3).join("; ")}`);
    }
    return {
      summary: `Wrote ${created} draft(s); ${passed} passed verification and wait for review.${notes.length ? ` ${notes.join(" | ")}` : ""}${skipped.length ? ` Skipped: ${skipped.join("; ")}.` : ""}`.slice(0, 1500),
      created,
      usedAi: created > 0 || cost > 0,
      costMicros: cost,
      blocked: created === 0 && notes.length ? notes[0] : undefined,
    };
  });
}

/* ------------------------------ landing pages ------------------------------ */

const LandingSchema = z.object({
  title: boundedText(70, 5),
  metaDescription: boundedText(155, 20),
  hero: z.object({ headline: boundedText(90), subheadline: boundedText(220), cta: boundedText(30) }),
  problem: boundedList(boundedText(220), 5, 2),
  features: boundedList(z.object({ title: boundedText(60), description: boundedText(240) }), 6, 2),
  steps: boundedList(z.object({ title: boundedText(60), description: boundedText(240) }), 5, 2),
  faq: boundedList(z.object({ q: boundedText(200), a: boundedText(600) }), 6, 2),
  ctaHeadline: boundedText(90),
  ctaLabel: boundedText(30),
});

export type LandingTarget = { segment: string; problem: string; score: number; sources: SourceRef[] };

/** Strong segments / problems that have no landing page yet. */
export async function pickLandingTargets(db: Db, organizationId: number, productId: number, audience: string): Promise<LandingTarget[]> {
  const existing = await db.select({ segment: pages.segment, status: pages.status }).from(pages).where(and(eq(pages.organizationId, organizationId), eq(pages.productId, productId), eq(pages.kind, "landing")));
  const have = new Set(existing.filter((p) => p.status !== "rejected" && p.status !== "archived").map((p) => norm(p.segment)));
  const out: LandingTarget[] = [];
  const opps = await db
    .select()
    .from(opportunities)
    .where(and(eq(opportunities.organizationId, organizationId), eq(opportunities.productId, productId), ne(opportunities.status, "dismissed")))
    .orderBy(desc(opportunities.score))
    .limit(5);
  for (const o of opps) if (o.score >= 50) out.push({ segment: o.audience || o.title, problem: o.title, score: o.score, sources: o.findingIds.slice(0, 5).map((id) => ({ type: "finding", id })) });
  const segs = await db
    .select()
    .from(findings)
    .where(and(eq(findings.organizationId, organizationId), eq(findings.productId, productId), eq(findings.category, "segment"), ne(findings.status, "dismissed")))
    .orderBy(desc(findings.confidence))
    .limit(5);
  for (const f of segs) if (f.confidence >= 50) out.push({ segment: f.title, problem: f.detail || f.title, score: f.confidence, sources: [{ type: "finding", id: f.id }] });
  if (!existing.length && !out.length) out.push({ segment: audience || "general", problem: "", score: 40, sources: [] });
  const seen = new Set<string>();
  return out
    .filter((t) => {
      const k = norm(t.segment);
      if (!k || have.has(k) || seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => b.score - a.score);
}

export const MAX_LANDING_PER_RUN = 2;

export function landingBlocks(l: z.infer<typeof LandingSchema>): { blocks: Page["blocks"]; faq: Page["faq"] } {
  return {
    blocks: [
      { type: "hero", headline: l.hero.headline, subheadline: l.hero.subheadline, cta: l.hero.cta },
      { type: "problem", points: l.problem },
      { type: "features", items: l.features },
      { type: "steps", items: l.steps },
      { type: "faq", items: l.faq.map((f) => ({ title: f.q, description: f.a })) },
      { type: "cta", headline: l.ctaHeadline, label: l.ctaLabel },
    ],
    faq: l.faq,
  };
}

/** One landing page per strong segment or problem; facts and features only from verified product knowledge. */
export async function runLandingPageGenerator(db: Db, input: IntelInput): Promise<IntelResult> {
  return runGrowthTask(db, input, "content", "Create landing pages for strong segments", async (run) => {
    const ctx = await loadOrgProduct(db, input.organizationId, input.productId);
    if (!ctx) return notFound();
    const { product } = ctx;
    if (!product.description.trim() && !product.tagline.trim()) {
      return { summary: "No product facts to write from.", created: 0, usedAi: false, costMicros: 0, blocked: "Add a tagline or description to the product first." };
    }
    const targets = (await pickLandingTargets(db, input.organizationId, product.id, product.audience)).slice(0, MAX_LANDING_PER_RUN);
    if (targets.length === 0) return { summary: "Every strong segment already has a landing page.", created: 0, usedAi: false, costMicros: 0 };
    const fb = await loadFactBase(db, input.organizationId, product, []);
    let created = 0;
    let passed = 0;
    let cost = 0;
    const notes: string[] = [];
    for (const t of targets) {
      const ai = await runAI(db, {
        organizationId: input.organizationId,
        productId: product.id,
        agent: "content",
        purpose: `Landing page for ${t.segment}`,
        system:
          "You write honest landing pages. Use ONLY the numbered product facts for anything about the product; features must be stated in those facts. " +
          "Never include testimonials, reviews, ratings, customer logos or counts, user numbers, results claims, prices, awards or guarantees, and never invent numbers. No superlatives. " +
          "Problem points describe the visitor's situation in general terms. Steps describe how a visitor gets started without inventing UI details beyond the facts.",
        prompt: `Audience / segment: ${t.segment}\n${t.problem ? `Problem: ${t.problem}\n` : ""}\nProduct facts:\n${factsForPrompt(fb)}\n\nWrite the landing page.`,
        schema: LandingSchema,
        maxTokens: 2500,
        signal: input.signal,
      });
      cost += ai.costMicros;
      if (!ai.ok) {
        notes.push(aiFallbackNote(ai));
        if (ai.reason !== "error") break;
        continue;
      }
      const { blocks, faq } = landingBlocks(ai.data);
      const slug = await uniqueSlug(db, product.id, `for-${t.segment}`);
      const [row] = await db
        .insert(pages)
        .values({
          organizationId: input.organizationId,
          productId: product.id,
          kind: "landing",
          slug,
          title: ai.data.title,
          metaDescription: ai.data.metaDescription,
          keyword: "",
          segment: t.segment.slice(0, 120),
          blocks,
          faq,
          sources: t.sources,
          status: "draft",
          target: "aura",
          createdBy: "content",
          agentRunId: run.id,
        })
        .returning();
      created++;
      const v = await verifyAndStore(db, input.organizationId, row.id, "content");
      if (v?.passed) passed++;
      else notes.push(`landing page for "${t.segment}" held as draft: ${[...(v?.quality.issues ?? []), ...(v?.compliance.issues ?? [])].slice(0, 2).join("; ") || "claims could not be verified"}`);
    }
    return {
      summary: `Created ${created} landing page(s); ${passed} passed verification.${notes.length ? ` ${notes.join(" | ")}` : ""}`.slice(0, 1500),
      created,
      usedAi: created > 0 || cost > 0,
      costMicros: cost,
      blocked: created === 0 && notes.length ? notes[0] : undefined,
    };
  });
}
