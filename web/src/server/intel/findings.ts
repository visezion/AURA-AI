import { and, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { entityLinks, findings, type AgentKind, type ClaimType, type Evidence, type FindingCategory } from "@/db/schema";
import { sha256 } from "../crypto";
import { addDays } from "../agents/util";

/** Lower-cases and collapses whitespace and quote styles so a verbatim check survives formatting. */
export function normalizeForQuote(s: string): string {
  return s
    .toLowerCase()
    .replace(/[‘’‛`]/g, "'")
    .replace(/[“”‟]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/…/g, "...")
    .replace(/\s+/g, " ")
    .trim();
}

/** True when `quote` appears verbatim (after normalisation) in the title or excerpt of one of the evidence items. */
export function quoteIsVerbatim(quote: string, items: Pick<Evidence, "title" | "excerpt">[]): boolean {
  const q = normalizeForQuote(quote);
  if (q.length < 12) return false;
  return items.some((e) => normalizeForQuote(`${e.title}\n${e.excerpt}`).includes(q));
}

export type FindingInput = {
  organizationId: number;
  productId: number | null;
  agent: AgentKind;
  agentRunId?: number | null;
  category: FindingCategory;
  /** What the agent claims; facts that cannot be verified verbatim are downgraded to inference. */
  claimType: ClaimType;
  title: string;
  detail?: string;
  quote?: string;
  /** The evidence the finding is based on (must belong to the organisation). */
  evidence: Pick<Evidence, "id" | "url" | "title" | "excerpt" | "publishedAt">[];
  confidence: number;
  impact: "low" | "medium" | "high";
  recommendedAction?: string;
  /** Days until the finding should be re-checked (default 30). */
  freshDays?: number;
  /** Stable identity; defaults to category + normalised title. */
  dedupeKey?: string;
};

export type RecordedFinding = { id: number; claimType: ClaimType; downgraded: boolean; created: boolean };

/**
 * The single way findings are stored. Enforces the research rules:
 * - a "fact" needs a quote found verbatim in its cited evidence, else it becomes an "inference";
 * - an "inference" needs at least one evidence item, else it becomes a "hypothesis";
 * - hypotheses are capped at 40% confidence; inferences at 80%;
 * - the source URL/date come from the evidence, never from the model.
 * Re-recording the same finding updates it instead of duplicating.
 */
export async function recordFinding(db: Db, f: FindingInput): Promise<RecordedFinding> {
  let claimType = f.claimType;
  const quote = (f.quote ?? "").trim().slice(0, 1000);
  const quoted = quote ? f.evidence.filter((e) => quoteIsVerbatim(quote, [e])) : [];
  if (claimType === "fact" && quoted.length === 0) claimType = "inference";
  if (claimType === "inference" && f.evidence.length === 0) claimType = "hypothesis";
  const downgraded = claimType !== f.claimType;
  const cap = claimType === "hypothesis" ? 40 : claimType === "inference" ? 80 : 100;
  const confidence = Math.max(0, Math.min(cap, Math.round(f.confidence)));
  const primary = quoted[0] ?? f.evidence[0];
  const title = f.title.trim().slice(0, 300);
  const dedupeKey = f.dedupeKey ?? sha256(`${f.productId ?? 0}:${f.category}:${title.toLowerCase().replace(/\W+/g, " ").trim()}`);
  const values = {
    organizationId: f.organizationId,
    productId: f.productId,
    category: f.category,
    claimType,
    title,
    detail: (f.detail ?? "").slice(0, 4000),
    quote: quoted.length ? quote : "",
    sourceUrl: primary?.url ?? "",
    sourceDate: primary?.publishedAt ?? null,
    evidenceIds: [...new Set(f.evidence.map((e) => e.id))],
    confidence,
    impact: f.impact,
    recommendedAction: (f.recommendedAction ?? "").slice(0, 1000),
    freshUntil: addDays(new Date(), f.freshDays ?? 30),
    agent: f.agent,
    agentRunId: f.agentRunId ?? null,
    dedupeKey,
  };
  const [existing] = await db
    .select({ id: findings.id, status: findings.status })
    .from(findings)
    .where(and(eq(findings.organizationId, f.organizationId), eq(findings.dedupeKey, dedupeKey)));
  if (existing) {
    // Keep a person's decision (accepted/dismissed); refresh everything else.
    const status = existing.status === "stale" ? "new" : existing.status;
    await db
      .update(findings)
      .set({ ...values, status, updatedAt: new Date() })
      .where(eq(findings.id, existing.id));
    return { id: existing.id, claimType, downgraded, created: false };
  }
  const [row] = await db.insert(findings).values(values).returning({ id: findings.id });
  return { id: row!.id, claimType, downgraded, created: true };
}

/** Adds a knowledge-graph edge (idempotent). Types are table-like names: product, competitor, finding, opportunity, strategy, keyword, post, evidence… */
export async function linkEntities(
  db: Db,
  organizationId: number,
  from: { type: string; id: number },
  relation: string,
  to: { type: string; id: number },
): Promise<void> {
  await db
    .insert(entityLinks)
    .values({ organizationId, fromType: from.type, fromId: from.id, relation, toType: to.type, toId: to.id })
    .onConflictDoNothing();
}
