import { and, eq, gte, isNotNull, lt, sql } from "drizzle-orm";
import type { Db } from "@/db";
import { conversions, dailyStats, posts, strategies, trackedLinks } from "@/db/schema";

export type KpiProgress = {
  metric: string;
  target: number;
  /** Null when the metric cannot be measured from AURA's own data (never estimated). */
  actual: number | null;
  unit: string;
  /** Null when it cannot be judged (not measurable, strategy not started, or too early). */
  onTrack: boolean | null;
  note: string;
};

type Kind = "revenue" | "signups" | "landing" | "conversions" | "clicks" | "engagement" | "posts";

/** Maps a free-text KPI name to something AURA actually measures. */
export function kpiKind(metric: string): Kind | null {
  const m = metric.toLowerCase().replace(/[^a-z0-9]+/g, " ");
  if (/revenue|mrr|sales/.test(m)) return "revenue";
  if (/sign ?ups?|registrations?/.test(m)) return "signups";
  if (/landing|page views?|visits?/.test(m)) return "landing";
  if (/conversion|purchase|trial/.test(m)) return "conversions";
  if (/click/.test(m)) return "clicks";
  if (/engagement|reactions?|likes?|interactions?/.test(m)) return "engagement";
  if (/posts?/.test(m) && /publish|post count|posts?$|number of/.test(m)) return "posts";
  return null;
}

const DAY = 86_400_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Actual KPI values of a strategy, measured from real data since the strategy became active
 * (its last status change). Metrics AURA cannot measure are reported as "not measurable yet".
 */
export async function strategyProgress(db: Db, organizationId: number, strategyId: number, now: Date = new Date()): Promise<KpiProgress[]> {
  const [st] = await db.select().from(strategies).where(and(eq(strategies.id, strategyId), eq(strategies.organizationId, organizationId)));
  if (!st) return [];
  const started = st.status === "active" || st.status === "completed";
  const since = st.updatedAt;
  const out: KpiProgress[] = [];
  for (const k of st.kpis) {
    const kind = kpiKind(k.metric);
    const base = { metric: k.metric, target: k.target };
    if (!kind) {
      out.push({ ...base, actual: null, unit: "", onTrack: null, note: "Not measurable yet: AURA has no data source for this metric." });
      continue;
    }
    const unit = { revenue: "USD", signups: "signups", landing: "views", conversions: "conversions", clicks: "clicks", engagement: "reactions", posts: "posts" }[kind];
    if (!started) {
      out.push({ ...base, actual: null, unit, onTrack: null, note: `Not started: measured from the day the strategy is activated (status is ${st.status}).` });
      continue;
    }
    const windowEnd = new Date(since.getTime() + Math.max(1, k.window_days) * DAY);
    const end = windowEnd < now ? windowEnd : now;
    let actual: number | null = null;
    let extra = "";
    const pid = st.productId;
    if (kind === "clicks") {
      const [r] = await db
        .select({ v: sql<number>`coalesce(sum(${trackedLinks.clicks}), 0)::int` })
        .from(trackedLinks)
        .innerJoin(posts, eq(posts.id, trackedLinks.postId))
        .where(and(eq(trackedLinks.organizationId, organizationId), eq(trackedLinks.productId, pid), gte(posts.publishedAt, since), lt(posts.publishedAt, end)));
      actual = Number(r?.v ?? 0);
      extra = "Clicks on tracked links of posts published in the window.";
    } else if (kind === "landing" || kind === "signups") {
      const [r] = await db
        .select({ v: sql<number>`coalesce(sum(${dailyStats.value}), 0)::int` })
        .from(dailyStats)
        .where(
          and(
            eq(dailyStats.organizationId, organizationId),
            eq(dailyStats.productId, pid),
            eq(dailyStats.metric, kind === "landing" ? "landing_views" : "signups"),
            gte(dailyStats.day, iso(since)),
            lt(dailyStats.day, iso(new Date(end.getTime() + DAY))),
          ),
        );
      actual = Number(r?.v ?? 0);
      extra = "Counted by AURA's own landing page.";
    } else if (kind === "conversions") {
      const [r] = await db
        .select({ v: sql<number>`count(*)::int` })
        .from(conversions)
        .where(and(eq(conversions.organizationId, organizationId), eq(conversions.productId, pid), gte(conversions.occurredAt, since), lt(conversions.occurredAt, end), sql`${conversions.kind} <> 'refund'`));
      actual = Number(r?.v ?? 0);
      extra = "Recorded conversion events.";
    } else if (kind === "revenue") {
      const rows = await db
        .select({ currency: conversions.currency, v: sql<number>`coalesce(sum(${conversions.valueMicros}), 0)::float8` })
        .from(conversions)
        .where(and(eq(conversions.organizationId, organizationId), eq(conversions.productId, pid), gte(conversions.occurredAt, since), lt(conversions.occurredAt, end)))
        .groupBy(conversions.currency);
      if (rows.length > 1) extra = "Revenue is recorded in several currencies, so no single total is shown.";
      else {
        actual = rows.length ? Number(rows[0]!.v) / 1_000_000 : 0;
        extra = `Recorded revenue${rows[0] ? ` (${rows[0].currency})` : ""}, net of refunds.`;
      }
    } else if (kind === "posts") {
      const [r] = await db
        .select({ v: sql<number>`count(*)::int` })
        .from(posts)
        .where(and(eq(posts.organizationId, organizationId), eq(posts.productId, pid), eq(posts.status, "published"), gte(posts.publishedAt, since), lt(posts.publishedAt, end)));
      actual = Number(r?.v ?? 0);
    } else {
      const rows = await db
        .select({ metrics: posts.metrics })
        .from(posts)
        .where(and(eq(posts.organizationId, organizationId), eq(posts.productId, pid), eq(posts.status, "published"), gte(posts.publishedAt, since), lt(posts.publishedAt, end), isNotNull(posts.metrics)));
      actual = rows.reduce((a, r) => a + Object.values(r.metrics ?? {}).reduce((x, v) => x + (Number.isFinite(v) ? v : 0), 0), 0);
      extra = `Platform-reported reactions on ${rows.length} measured post(s).`;
    }
    if (actual === null) {
      out.push({ ...base, actual, unit, onTrack: null, note: extra });
      continue;
    }
    const elapsedDays = (end.getTime() - since.getTime()) / DAY;
    let onTrack: boolean | null;
    let pace: string;
    if (elapsedDays >= k.window_days) {
      onTrack = actual >= k.target;
      pace = onTrack ? "Window finished: target reached." : "Window finished: target not reached.";
    } else if (elapsedDays < 1) {
      onTrack = null;
      pace = "Too early to judge (less than a day since activation).";
    } else {
      const expected = (k.target * elapsedDays) / k.window_days;
      onTrack = actual >= expected;
      pace = `Day ${Math.floor(elapsedDays)} of ${k.window_days}: ${onTrack ? "at or above" : "below"} the straight-line pace (${Number(expected.toFixed(1))}).`;
    }
    out.push({ ...base, actual, unit, onTrack, note: `${pace} ${extra}`.trim() });
  }
  return out;
}

