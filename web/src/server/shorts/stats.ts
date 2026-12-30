import { and, eq, gte, inArray, like, lt, sql } from "drizzle-orm";
import type { Db } from "@/db";
import { posts } from "@/db/schema";
import { NEWS_TOPIC_PREFIX } from "./topic";

const DAY = 86_400_000;
const utcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

/** Counts for Settings: news videos scheduled and published today. */
export async function newsToday(db: Db, organizationId: number, productId: number | undefined, now = new Date()): Promise<{ scheduled: number; published: number }> {
  if (!productId) return { scheduled: 0, published: 0 };
  const dayStart = utcDay(now);
  const rows = await db
    .select({ status: posts.status, n: sql<number>`count(*)::int` })
    .from(posts)
    .where(and(eq(posts.organizationId, organizationId), eq(posts.productId, productId), like(posts.topic, `${NEWS_TOPIC_PREFIX}%`), gte(posts.scheduledAt, dayStart), lt(posts.scheduledAt, new Date(dayStart.getTime() + DAY)), inArray(posts.status, ["scheduled", "publishing", "published"])))
    .groupBy(posts.status);
  const n = (s: string) => Number(rows.find((r) => r.status === s)?.n ?? 0);
  return { scheduled: n("scheduled") + n("publishing"), published: n("published") };
}
