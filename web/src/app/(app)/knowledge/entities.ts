import { and, eq, ilike, inArray, or, sql } from "drizzle-orm";
import type { Db } from "@/db";
import { competitors, findings, keywords, knowledge, opportunities, products, strategies } from "@/db/schema";

export const ENTITY_TYPES = ["knowledge", "finding", "competitor", "opportunity", "strategy", "keyword"] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];

export const ENTITY_LABELS: Record<EntityType, { singular: string; plural: string; page: string }> = {
  knowledge: { singular: "Knowledge item", plural: "Knowledge", page: "/knowledge" },
  finding: { singular: "Finding", plural: "Findings", page: "/market" },
  competitor: { singular: "Competitor", plural: "Competitors", page: "/competitors" },
  opportunity: { singular: "Opportunity", plural: "Opportunities", page: "/opportunities" },
  strategy: { singular: "Strategy", plural: "Strategies", page: "/strategy" },
  keyword: { singular: "Keyword", plural: "Keywords", page: "/growth" },
};

export function isEntityType(v: string): v is EntityType {
  return (ENTITY_TYPES as readonly string[]).includes(v);
}

export type Hit = { type: EntityType; id: number; title: string; snippet: string; meta: string; productId: number | null };

const esc = (q: string) => `%${q.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
const clip = (s: string, n = 180) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** Simple ILIKE search per table, always scoped to the organization. */
export async function searchAll(db: Db, orgId: number, q: string, productId: number | null, perTable = 8): Promise<Hit[]> {
  const p = esc(q);
  const [k, f, c, o, s, kw] = await Promise.all([
    db.select().from(knowledge).where(and(eq(knowledge.organizationId, orgId), productId ? eq(knowledge.productId, productId) : undefined, or(ilike(knowledge.title, p), ilike(knowledge.content, p)))).limit(perTable),
    db.select().from(findings).where(and(eq(findings.organizationId, orgId), productId ? eq(findings.productId, productId) : undefined, or(ilike(findings.title, p), ilike(findings.detail, p), ilike(findings.quote, p)))).limit(perTable),
    db.select().from(competitors).where(and(eq(competitors.organizationId, orgId), productId ? eq(competitors.productId, productId) : undefined, or(ilike(competitors.name, p), ilike(competitors.description, p), ilike(competitors.website, p)))).limit(perTable),
    db.select().from(opportunities).where(and(eq(opportunities.organizationId, orgId), productId ? eq(opportunities.productId, productId) : undefined, or(ilike(opportunities.title, p), ilike(opportunities.description, p), ilike(opportunities.audience, p)))).limit(perTable),
    db.select().from(strategies).where(and(eq(strategies.organizationId, orgId), productId ? eq(strategies.productId, productId) : undefined, or(ilike(strategies.title, p), ilike(strategies.objective, p), ilike(strategies.positioning, p)))).limit(perTable),
    db.select().from(keywords).where(and(eq(keywords.organizationId, orgId), productId ? eq(keywords.productId, productId) : undefined, ilike(keywords.keyword, p))).limit(perTable),
  ]);
  return [
    ...k.map((r): Hit => ({ type: "knowledge", id: r.id, title: r.title, snippet: clip(r.content), meta: `${r.kind} · ${r.status}`, productId: r.productId })),
    ...f.map((r): Hit => ({ type: "finding", id: r.id, title: r.title, snippet: clip(r.detail), meta: `${r.category} · ${r.claimType}`, productId: r.productId })),
    ...c.map((r): Hit => ({ type: "competitor", id: r.id, title: r.name, snippet: clip(r.description), meta: r.status, productId: r.productId })),
    ...o.map((r): Hit => ({ type: "opportunity", id: r.id, title: r.title, snippet: clip(r.description), meta: `score ${r.score} · ${r.status}`, productId: r.productId })),
    ...s.map((r): Hit => ({ type: "strategy", id: r.id, title: r.title, snippet: clip(r.objective), meta: r.status, productId: r.productId })),
    ...kw.map((r): Hit => ({ type: "keyword", id: r.id, title: r.keyword, snippet: "", meta: `${r.intent} · ${r.status}`, productId: r.productId })),
  ];
}

export async function countsByType(db: Db, orgId: number, productId: number | null): Promise<Record<EntityType, number>> {
  const one = async (table: typeof knowledge | typeof findings | typeof competitors | typeof opportunities | typeof strategies | typeof keywords) => {
    const t = table as typeof knowledge;
    const [r] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(t)
      .where(and(eq(t.organizationId, orgId), productId ? eq(t.productId, productId) : undefined));
    return r?.n ?? 0;
  };
  const [a, b, c, d, e, f] = await Promise.all([one(knowledge), one(findings), one(competitors), one(opportunities), one(strategies), one(keywords)]);
  return { knowledge: a, finding: b, competitor: c, opportunity: d, strategy: e, keyword: f };
}

/** Loads a record of any entity type, scoped to the organization. */
export async function loadEntity(db: Db, orgId: number, type: EntityType, id: number): Promise<Record<string, unknown> | null> {
  const table = { knowledge, finding: findings, competitor: competitors, opportunity: opportunities, strategy: strategies, keyword: keywords }[type] as typeof knowledge;
  const [row] = await db.select().from(table).where(and(eq(table.organizationId, orgId), eq(table.id, id))).limit(1);
  return (row as Record<string, unknown> | undefined) ?? null;
}

export function entityTitle(type: EntityType, row: Record<string, unknown>): string {
  return String((type === "competitor" ? row.name : type === "keyword" ? row.keyword : row.title) ?? `#${row.id}`);
}

/** Resolves display titles for linked records (any type), org-scoped. Unknown types fall back to "type #id". */
export async function resolveTitles(db: Db, orgId: number, refs: { type: string; id: number }[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const byType = new Map<string, number[]>();
  for (const r of refs) byType.set(r.type, [...(byType.get(r.type) ?? []), r.id]);
  await Promise.all(
    [...byType.entries()].map(async ([type, ids]) => {
      if (isEntityType(type)) {
        const table = { knowledge, finding: findings, competitor: competitors, opportunity: opportunities, strategy: strategies, keyword: keywords }[type] as typeof knowledge;
        const rows = await db.select().from(table).where(and(eq(table.organizationId, orgId), inArray(table.id, ids)));
        for (const row of rows) out.set(`${type}:${row.id}`, entityTitle(type, row as unknown as Record<string, unknown>));
      } else if (type === "product") {
        const rows = await db.select({ id: products.id, name: products.name }).from(products).where(and(eq(products.organizationId, orgId), inArray(products.id, ids)));
        for (const row of rows) out.set(`product:${row.id}`, row.name);
      }
    }),
  );
  return out;
}

