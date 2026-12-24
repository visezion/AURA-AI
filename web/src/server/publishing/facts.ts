import { and, desc, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db";
import { competitorSnapshots, competitors, evidence, findings, keywords, type Product } from "@/db/schema";
import { findKnowledge } from "../agents/framework";
import type { CompetitorProfile } from "../agents/intel";

export type CompetitorItem = { kind: "feature" | "pricing" | "audience" | "positioning"; text: string; quote: string; sourceUrl: string };
export type CompetitorFacts = { id: number; name: string; website: string; items: CompetitorItem[] };
export type FactBase = {
  product: Product;
  /** Statements about the product that may be written as facts: tagline, description, verified knowledge. */
  productFacts: string[];
  competitors: CompetitorFacts[];
  /** Source texts the page must not copy (evidence excerpts, competitor snapshots). */
  originals: { label: string; text: string }[];
};

/** Quoted profile items of a competitor (only items that carry a quote and a source address). */
export function competitorItems(profile: Record<string, unknown>): CompetitorItem[] {
  const p = profile as CompetitorProfile;
  const out: CompetitorItem[] = [];
  const ok = (quote?: string, url?: string) => !!quote && quote.trim().length >= 8 && !!url;
  for (const f of p.features ?? []) if (ok(f.quote, f.sourceUrl)) out.push({ kind: "feature", text: f.name, quote: f.quote, sourceUrl: f.sourceUrl });
  for (const f of p.pricing ?? []) if (ok(f.quote, f.sourceUrl)) out.push({ kind: "pricing", text: `${f.plan}: ${f.price}`, quote: f.quote, sourceUrl: f.sourceUrl });
  for (const f of p.audience ?? []) if (ok(f.quote, f.sourceUrl)) out.push({ kind: "audience", text: f.text, quote: f.quote, sourceUrl: f.sourceUrl });
  for (const f of p.positioning ?? []) if (ok(f.quote, f.sourceUrl)) out.push({ kind: "positioning", text: f.text, quote: f.quote, sourceUrl: f.sourceUrl });
  return out;
}

/** A comparison or alternative page needs at least two quoted items for every competitor it names. */
export const MIN_COMPETITOR_QUOTES = 2;

export type SourceRef = { type: string; id: number; url?: string };

/** Loads the facts a page may rely on, following the page's own `sources` for competitors and originals. */
export async function loadFactBase(db: Db, organizationId: number, product: Product, sources: SourceRef[] = []): Promise<FactBase> {
  const ids = (type: string) => sources.filter((s) => s.type === type).map((s) => s.id);
  const knowledgeRows = await findKnowledge(db, { organizationId, productId: product.id, statuses: ["verified"], limit: 100 });
  const productFacts = [
    product.tagline,
    ...(product.description ? product.description.split(/\n+|(?<=[.!?])\s+/).map((s) => s.trim()) : []),
    ...knowledgeRows.map((k) => (k.content && k.content !== k.title ? `${k.title}: ${k.content}` : k.title)),
  ].filter((s) => s && s.length >= 3);

  const comps = ids("competitor").length
    ? await db
        .select()
        .from(competitors)
        .where(and(eq(competitors.organizationId, organizationId), eq(competitors.productId, product.id), inArray(competitors.id, ids("competitor"))))
    : [];
  const competitorFacts = comps.map((c) => ({ id: c.id, name: c.name, website: c.website, items: competitorItems(c.profile) }));

  const originals: FactBase["originals"] = [];
  const evidenceIds = new Set(ids("evidence"));
  const findingIds = ids("finding");
  if (findingIds.length) {
    const fs = await db.select({ ids: findings.evidenceIds }).from(findings).where(and(eq(findings.organizationId, organizationId), inArray(findings.id, findingIds)));
    for (const f of fs) f.ids.forEach((i) => evidenceIds.add(i));
  }
  const keywordIds = ids("keyword");
  if (keywordIds.length) {
    const ks = await db.select({ ids: keywords.evidenceIds }).from(keywords).where(and(eq(keywords.organizationId, organizationId), inArray(keywords.id, keywordIds)));
    for (const k of ks) k.ids.forEach((i) => evidenceIds.add(i));
  }
  if (evidenceIds.size) {
    const rows = await db.select().from(evidence).where(and(eq(evidence.organizationId, organizationId), inArray(evidence.id, [...evidenceIds])));
    for (const e of rows) originals.push({ label: `evidence ${e.id} (${e.url})`, text: `${e.title}\n${e.excerpt}` });
  }
  if (comps.length) {
    const snaps = await db
      .select()
      .from(competitorSnapshots)
      .where(and(eq(competitorSnapshots.organizationId, organizationId), inArray(competitorSnapshots.competitorId, comps.map((c) => c.id))))
      .orderBy(desc(competitorSnapshots.fetchedAt))
      .limit(30);
    for (const s of snaps) originals.push({ label: `competitor page ${s.url}`, text: s.text });
  }
  return { product, productFacts, competitors: competitorFacts, originals };
}

/** All fact text in one lower-case string, for deterministic checks (numbers, superlatives). */
export function factText(fb: FactBase): string {
  return [fb.product.name, ...fb.productFacts, ...fb.competitors.flatMap((c) => [c.name, ...c.items.flatMap((i) => [i.text, i.quote])])].join("\n").toLowerCase();
}

/** Facts as a numbered list for prompts. */
export function factsForPrompt(fb: FactBase): string {
  const lines = [`Product name: ${fb.product.name}`, ...fb.productFacts.map((f, i) => `P${i + 1}. ${f}`)];
  for (const c of fb.competitors) for (const [i, it] of c.items.entries()) lines.push(`C:${c.name}#${i + 1}. (${it.kind}) ${it.text} — quote: "${it.quote}" (${it.sourceUrl})`);
  return lines.join("\n");
}
