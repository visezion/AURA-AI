import crypto from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { query, type Db } from "@/db";
import { campaigns, posts, products, trackedLinks } from "@/db/schema";
import { buildUtm } from "@/server/revenue/utm";

export type DailyMetric = "landing_views" | "link_clicks" | "signups";

export async function recordDaily(db: Db, organizationId: number, productId: number, metric: DailyMetric, by = 1): Promise<void> {
  await query(db, sql`
    insert into daily_stats (organization_id, product_id, day, metric, value)
    values (${organizationId}, ${productId}, current_date, ${metric}, ${by})
    on conflict (product_id, day, metric) do update set value = daily_stats.value + ${by}
  `);
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function randomCode(len = 8): string {
  let out = "";
  while (out.length < len) {
    for (const b of crypto.randomBytes(len * 2)) {
      if (b < 248 && out.length < len) out += BASE62[b % 62];
    }
  }
  return out;
}

/**
 * Replaces AURA tracking links that only work on this computer with the address they point to.
 * Used before anything leaves the system while AURA has no public address.
 */
export async function resolveLocalTrackedLinks(db: Db, organizationId: number, text: string): Promise<string> {
  const re = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?\/l\/([A-Za-z0-9]{4,32})\b/g;
  const codes = [...new Set([...text.matchAll(re)].map((m) => m[1]!))];
  if (codes.length === 0) return text;
  const rows = await db
    .select({ code: trackedLinks.code, targetUrl: trackedLinks.targetUrl })
    .from(trackedLinks)
    .where(and(eq(trackedLinks.organizationId, organizationId), inArray(trackedLinks.code, codes)));
  const target = new Map(rows.map((r) => [r.code, r.targetUrl]));
  return text.replace(re, (whole, code: string) => target.get(code) ?? whole);
}

export async function createTrackedLink(
  db: Db,
  input: { organizationId: number; productId: number; postId: number | null; targetUrl: string },
): Promise<{ code: string; url: string }> {
  const base = (process.env.AURA_PUBLIC_URL ?? "http://localhost:3000").replace(/\/+$/, "");
  const [product] = await db.select({ slug: products.slug }).from(products).where(eq(products.id, input.productId));
  let channel: string | null = null;
  let campaignName: string | null = null;
  if (input.postId) {
    const [p] = await db
      .select({ channel: posts.channel, campaign: campaigns.name })
      .from(posts)
      .leftJoin(campaigns, eq(campaigns.id, posts.campaignId))
      .where(eq(posts.id, input.postId));
    channel = p?.channel ?? null;
    campaignName = p?.campaign ?? null;
  }
  for (let i = 0; i < 5; i++) {
    const code = randomCode();
    const utm = buildUtm({ code, channel, campaignName, productSlug: product?.slug ?? "product" });
    const inserted = await db
      .insert(trackedLinks)
      .values({ code, organizationId: input.organizationId, productId: input.productId, postId: input.postId, targetUrl: input.targetUrl, utm })
      .onConflictDoNothing()
      .returning({ code: trackedLinks.code });
    if (inserted.length > 0) return { code, url: `${base}/l/${code}` };
  }
  throw new Error("Could not allocate a tracking code.");
}
