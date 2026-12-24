import { and, eq, sql } from "drizzle-orm";
import type { Db } from "./index";
import { appSettings, knowledge, organizations, products } from "./schema";
import portfolio from "./portfolio.json";

type PortfolioProduct = {
  slug: string;
  name: string;
  url: string;
  tagline: string;
  description: string;
  audience: string;
  tone: string;
  facts: { statement: string; status: "verified" | "unknown"; sourceUrl: string }[];
  unknowns: string[];
};

const SEED_FLAG = "portfolio_seeded_v1";

/**
 * First-run data: a default organization and the owner's three portfolio products, with facts taken
 * from their public READMEs (portfolio.json). Missing facts are stored as "unknown", never guessed.
 * Runs once; existing products and data are left untouched.
 */
export async function seedDemo(db: Db): Promise<void> {
  const [flag] = await db.select().from(appSettings).where(eq(appSettings.key, SEED_FLAG));
  if (flag) return;

  let [org] = await db.select().from(organizations).where(eq(organizations.slug, "default"));
  if (!org) {
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(organizations);
    if (n > 0) {
      await markSeeded(db);
      return; // organizations already exist (e.g. tests or a configured install)
    }
    [org] = await db.insert(organizations).values({ name: "My organization", slug: "default" }).returning();
  }

  for (const p of portfolio as PortfolioProduct[]) {
    let [product] = await db.select().from(products).where(eq(products.slug, p.slug));
    if (!product) {
      [product] = await db
        .insert(products)
        .values({
          organizationId: org.id,
          slug: p.slug,
          name: p.name,
          url: p.url,
          tagline: p.tagline,
          description: p.description,
          audience: p.audience,
          tone: p.tone || "professional",
        })
        .onConflictDoNothing()
        .returning();
      if (!product) continue;
    } else if (product.organizationId !== org.id) {
      continue;
    }

    const [{ n }] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(knowledge)
      .where(and(eq(knowledge.productId, product.id), eq(knowledge.createdBy, "seed")));
    if (n > 0) continue;

    const rows = [
      ...p.facts.map((f) => ({
        organizationId: org.id,
        productId: product.id,
        kind: "fact" as const,
        title: f.statement.slice(0, 300),
        content: f.statement,
        status: f.status,
        sourceUrl: f.sourceUrl,
        confidence: f.status === "verified" ? 90 : 0,
        createdBy: "seed",
      })),
      ...p.unknowns.map((u) => ({
        organizationId: org.id,
        productId: product.id,
        kind: "fact" as const,
        title: `Unknown: ${u}`.slice(0, 300),
        content: "Not stated in the public documentation. Do not claim anything about this until the owner confirms it.",
        status: "unknown" as const,
        sourceUrl: p.url,
        confidence: 0,
        createdBy: "seed",
      })),
    ];
    if (rows.length) await db.insert(knowledge).values(rows);
  }
  await markSeeded(db);
}

async function markSeeded(db: Db) {
  await db.insert(appSettings).values({ key: SEED_FLAG, value: new Date().toISOString() }).onConflictDoNothing();
}
