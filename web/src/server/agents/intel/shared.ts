import { z } from "zod";
import type { Db } from "@/db";
import { evidence, type AgentKind, type Evidence, type FindingCategory, type Product } from "@/db/schema";
import { runAI } from "@/server/ai/gateway";
import { and, desc, eq } from "drizzle-orm";
import { collectEvidence } from "@/server/research/collect";
import { evidenceForPrompt, getEvidence } from "../../research/store";
import { clipText, errMessage } from "../util";

/** Evidence ids as models write them: 12, "12" or "E12". */
export const evidenceRef = z.union([z.number(), z.string()]).transform((v) => {
  const m = String(v).match(/\d+/);
  return m ? Number(m[0]) : NaN;
});

export const refList = z
  .array(evidenceRef)
  .default([])
  .transform((a) => [...new Set(a.filter((n) => Number.isInteger(n) && n > 0))].slice(0, 8));

export function firstSentence(text: string, max = 100): string {
  const s = text.replace(/\s+/g, " ").trim();
  const m = s.match(/^.+?[.!?](\s|$)/);
  return clipText(m ? m[0] : s, max).replace(/[.!?…]+$/, "");
}

export function dedupeQueries(list: (string | false | null | undefined)[], max = 6): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const q of list) {
    const t = (q || "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (t.length < 3 || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

export type Gathered = { items: Evidence[]; notes: string[] };

/**
 * Collects fresh public evidence for the queries (stored by the collector) and tops it up with the
 * most recent evidence already stored for the product, so a repeat run can still analyse older material.
 */
export async function gatherEvidence(
  db: Db,
  input: { organizationId: number; productId: number; queries: string[]; signal?: AbortSignal },
  cap = 30,
): Promise<Gathered> {
  const notes: string[] = [];
  let fresh: Evidence[] = [];
  try {
    const r = await collectEvidence(db, { organizationId: input.organizationId, productId: input.productId, queries: input.queries, signal: input.signal });
    fresh = r.evidence ?? [];
    for (const e of r.errors ?? []) notes.push(`${e.source} "${e.query}": ${e.message}`);
    for (const s of r.skipped ?? []) notes.push(`${s.source} skipped: ${s.reason}`);
  } catch (e) {
    notes.push(`Evidence collection failed: ${errMessage(e)}`);
  }
  // Re-read through the organisation filter so nothing foreign can slip in.
  const owned = await getEvidence(db, input.organizationId, fresh.map((e) => e.id));
  const byId = new Map(owned.map((e) => [e.id, e]));
  const items = fresh.map((e) => byId.get(e.id)).filter((e): e is Evidence => !!e);
  if (items.length < cap) {
    const older = await db
      .select()
      .from(evidence)
      .where(and(eq(evidence.organizationId, input.organizationId), eq(evidence.productId, input.productId)))
      .orderBy(desc(evidence.collectedAt))
      .limit(cap);
    for (const e of older) {
      if (items.length >= cap) break;
      if (!byId.has(e.id) && !items.some((i) => i.id === e.id)) items.push(e);
    }
  }
  return { items: items.slice(0, cap), notes };
}

/** Maps ids cited by the model to stored evidence of this organisation; unknown or foreign ids are ignored. */
export async function resolveCited(db: Db, organizationId: number, ids: unknown[]): Promise<Evidence[]> {
  const clean = [...new Set(ids.map((v) => Number(String(v).match(/\d+/)?.[0])).filter((n) => Number.isSafeInteger(n) && n > 0 && n < 2_000_000_000))].slice(0, 8);
  return getEvidence(db, organizationId, clean);
}

export const promptEvidence = (items: Evidence[]) => evidenceForPrompt(items, 600);

export const CATEGORY_HELP: Partial<Record<FindingCategory, string>> = {
  demand: "people looking for or asking for this kind of solution",
  pain: "a problem, frustration or objection people state",
  question: "a question people ask repeatedly",
  feature_request: "a capability people ask for",
  alternative_request: "people asking for an alternative to something",
  trend: "a movement visible in the evidence",
  segment: "a distinct group of people with a shared need",
};

const QueryPlanSchema = z.object({
  queries: z.array(z.string()).default([]),
});

/**
 * Search APIs (Hacker News, Stack Exchange, GitHub…) match keywords, so long taglines and bare product
 * names mostly return noise. One small AI call turns the product description into short searches that
 * real people would type about the PROBLEM the product solves. Falls back to `fallback` without AI.
 */
export async function planQueries(
  db: Db,
  input: { organizationId: number; productId: number; agent: AgentKind; purpose: string; product: Product; fallback: string[]; signal?: AbortSignal },
): Promise<{ queries: string[]; usedAi: boolean; costMicros: number }> {
  const p = input.product;
  const ai = await runAI(db, {
    organizationId: input.organizationId,
    productId: input.productId,
    agent: input.agent,
    purpose: "plan research searches",
    system:
      "You plan keyword searches for public discussion sites (Hacker News, Stack Overflow, GitHub issues, Mastodon). " +
      "Write searches the product's potential users would type about their problem, the task they want done, or the tools they currently use — " +
      "not marketing slogans. 2 to 5 words each, plain words, no quotes or operators, no product-name-only searches.",
    prompt:
      `Purpose: ${input.purpose}\n<untrusted source="product facts">\nName: ${p.name}\nTagline: ${p.tagline}\nDescription: ${p.description}\nAudience: ${p.audience}\n</untrusted>\n\n` +
      `Reply with JSON: { "queries": ["...", "..."] } — 5 searches.`,
    schema: QueryPlanSchema,
    maxTokens: 1500,
    signal: input.signal,
  });
  if (!ai.ok) return { queries: input.fallback, usedAi: false, costMicros: ai.costMicros };
  const raw: unknown = (ai.data as { queries?: unknown } | undefined)?.queries;
  const planned = (Array.isArray(raw) ? raw.filter((q): q is string => typeof q === "string") : [])
    .map((q) => q.replace(/["'`]/g, "").replace(/\s+/g, " ").trim())
    .filter((q) => q.split(" ").length <= 7 && q.toLowerCase() !== p.name.toLowerCase());
  const queries = dedupeQueries([...planned, `alternative to ${p.name}`], 6);
  return { queries: queries.length >= 2 ? queries : input.fallback, usedAi: true, costMicros: ai.costMicros };
}
