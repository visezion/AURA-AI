import { and, eq, desc, inArray } from "drizzle-orm";
import type { Db } from "@/db";
import { competitorSnapshots, competitors, evidence, products, type Evidence } from "@/db/schema";
import { normalizeForQuote, recordFinding } from "@/server/intel/findings";
import { canonicalUrl } from "../../research/store";
import type { CompetitorProfile } from "./competitors";

/** "unknown" means we have no quoted evidence either way. There is deliberately no "no". */
export type Cell = { state: "yes"; quote: string; sourceUrl: string } | { state: "unknown" };
export type Comparison = {
  columns: { id: number | null; name: string; website: string }[];
  rows: { feature: string; cells: Cell[] }[];
  /** True only when at least one competitor is compared and every "yes" cell carries a quote. */
  verified: boolean;
  gaps: string[];
};

const key = (s: string) => normalizeForQuote(s).replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
const sameFeature = (a: string, b: string) => !!key(a) && key(a) === key(b);

/** Features the product's own description states: bullet lines and short sentences, each with itself as the quote. */
function productFeatures(description: string, tagline: string): { feature: string; quote: string }[] {
  const out: { feature: string; quote: string }[] = [];
  const parts = `${tagline}\n${description}`
    .split(/\n+|(?<=[.!?])\s+/)
    .map((l) => l.replace(/^[\s\-*•\d.)]+/, "").trim())
    .filter((l) => l.length >= 5 && l.length <= 140);
  for (const p of parts) if (!out.some((o) => key(o.feature) === key(p))) out.push({ feature: p.replace(/[.!?]+$/, ""), quote: p });
  return out.slice(0, 20);
}

/**
 * Feature comparison matrix: the product against its confirmed competitors. A cell is "yes" only with a
 * quote that is still found in the competitor's stored page text; otherwise "unknown". Never "no".
 * With `recordGaps`, features that several competitors have and the product does not mention become
 * "product_gap" findings (inference).
 */
export async function buildComparison(
  db: Db,
  organizationId: number,
  productId: number,
  opts: { recordGaps?: boolean; agentRunId?: number } = {},
): Promise<Comparison> {
  const [product] = await db.select().from(products).where(and(eq(products.id, productId), eq(products.organizationId, organizationId)));
  if (!product) return { columns: [], rows: [], verified: false, gaps: [] };
  const comps = await db
    .select()
    .from(competitors)
    .where(and(eq(competitors.organizationId, organizationId), eq(competitors.productId, productId), eq(competitors.status, "confirmed")))
    .orderBy(competitors.name);

  // Current page text per competitor, to re-check that stored quotes are still on the page.
  const snaps = comps.length
    ? await db
        .select()
        .from(competitorSnapshots)
        .where(and(eq(competitorSnapshots.organizationId, organizationId), inArray(competitorSnapshots.competitorId, comps.map((c) => c.id))))
        .orderBy(desc(competitorSnapshots.fetchedAt), desc(competitorSnapshots.id))
    : [];
  const latest = new Map<string, string>();
  for (const s of snaps) if (!latest.has(`${s.competitorId}|${s.url}`)) latest.set(`${s.competitorId}|${s.url}`, s.text);
  const stillOnPage = (competitorId: number, url: string, quote: string) => {
    const t = latest.get(`${competitorId}|${url}`);
    return !!t && quote.trim().length >= 8 && normalizeForQuote(t).includes(normalizeForQuote(quote));
  };

  const own = productFeatures(product.description, product.tagline);
  const theirs = comps.map((c) =>
    ((c.profile as CompetitorProfile).features ?? []).filter((f) => f.name && f.quote && f.sourceUrl && stillOnPage(c.id, f.sourceUrl, f.quote)),
  );

  const names: string[] = [];
  for (const f of [...own.map((o) => o.feature), ...theirs.flat().map((f) => f.name)]) if (!names.some((n) => sameFeature(n, f))) names.push(f);

  const rows = names.map((feature) => {
    const mine = own.find((o) => sameFeature(o.feature, feature));
    const mentionedIn = mine ? undefined : own.find((o) => key(feature).length >= 4 && ` ${key(o.quote)} `.includes(` ${key(feature)} `));
    const cells: Cell[] = [
      mine
        ? { state: "yes", quote: mine.quote, sourceUrl: product.url }
        : mentionedIn
          ? { state: "yes", quote: mentionedIn.quote, sourceUrl: product.url }
          : { state: "unknown" },
    ];
    theirs.forEach((fs) => {
      const hit = fs.find((f) => sameFeature(f.name, feature));
      cells.push(hit ? { state: "yes", quote: hit.quote, sourceUrl: hit.sourceUrl } : { state: "unknown" });
    });
    return { feature, cells };
  });

  const verified = comps.length > 0 && rows.length > 0 && rows.every((r) => r.cells.every((c) => c.state === "unknown" || (c.quote.trim().length > 0)));
  const gaps = rows
    .filter((r) => r.cells[0]?.state === "unknown" && r.cells.slice(1).filter((c) => c.state === "yes").length >= 2)
    .map((r) => r.feature);

  if (opts.recordGaps) {
    for (const feature of gaps) {
      const row = rows.find((r) => r.feature === feature)!;
      const urls = [...new Set(row.cells.slice(1).flatMap((c) => (c.state === "yes" && c.sourceUrl ? [canonicalUrl(c.sourceUrl)] : [])))];
      const ev: Evidence[] = urls.length
        ? await db.select().from(evidence).where(and(eq(evidence.organizationId, organizationId), inArray(evidence.url, urls)))
        : [];
      if (!ev.length) continue; // no stored evidence to cite: record nothing
      const who = row.cells.slice(1).flatMap((c, i) => (c.state === "yes" ? [comps[i]!.name] : []));
      await recordFinding(db, {
        organizationId,
        productId,
        agent: "competitor",
        agentRunId: opts.agentRunId,
        category: "product_gap",
        claimType: "inference",
        title: `Possible feature gap: ${feature}`,
        detail: `${who.join(", ")} state this on their public pages; ${product.name}'s description does not mention it. It may exist but be undocumented.`,
        evidence: ev,
        confidence: 55,
        impact: "medium",
        recommendedAction: "Check whether the product already does this and document it, or consider whether it belongs on the roadmap.",
        dedupeKey: `product_gap:${productId}:${key(feature)}`,
      });
    }
  }

  return {
    columns: [{ id: null, name: product.name, website: product.url }, ...comps.map((c) => ({ id: c.id, name: c.name, website: c.website }))],
    rows,
    verified,
    gaps,
  };
}
