import crypto from "node:crypto";
import { sql } from "drizzle-orm";
import { query, type Db } from "@/db";
import { trackedLinks } from "@/db/schema";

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

export async function createTrackedLink(
  db: Db,
  input: { organizationId: number; productId: number; postId: number | null; targetUrl: string },
): Promise<{ code: string; url: string }> {
  const base = (process.env.AURA_PUBLIC_URL ?? "http://localhost:3000").replace(/\/+$/, "");
  for (let i = 0; i < 5; i++) {
    const code = randomCode();
    const inserted = await db
      .insert(trackedLinks)
      .values({ code, organizationId: input.organizationId, productId: input.productId, postId: input.postId, targetUrl: input.targetUrl })
      .onConflictDoNothing()
      .returning({ code: trackedLinks.code });
    if (inserted.length > 0) return { code, url: `${base}/l/${code}` };
  }
  throw new Error("Could not allocate a tracking code.");
}
