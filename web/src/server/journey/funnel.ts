import { and, eq, gte, inArray, lte, sql } from "drizzle-orm";
import type { Db } from "@/db";
import { aiUsage, campaigns, conversions, dailyStats, evidence, findings, organizations, pages, posts, trackedLinks, trafficDaily } from "@/db/schema";
import { wilsonInterval } from "../stats";

export const MIN_STAGE_SAMPLE = 20;
export const NOT_ENOUGH_DATA = "not enough data";

export type StageKey = "discovery" | "awareness" | "visit" | "interest" | "registration" | "trial" | "conversion" | "retention";
export type Stage = {
  key: StageKey;
  label: string;
  /** Null when AURA has no data source for the stage in this range (never estimated). */
  count: number | null;
  unit: string;
  detail: string;
  /** True when the number is counted from real recorded data (a measured zero is real). */
  real: boolean;
  /** Stages measured in visitors/events can be compared with each other; items (posts, evidence) cannot. */
  comparable: boolean;
};
export type Transition = { from: StageKey; to: StageKey; rate: number | null; note: string };

export type JourneyReport = {
  from: string;
  to: string;
  productId: number | null;
  stages: Stage[];
  transitions: Transition[];
  biggestDrop: { from: StageKey; to: StageKey; rate: number; recommendation: string } | null;
  retention: { renewals: number; cancellations: number; renewalShare: { rate: number; low: number; high: number } | null; note: string };
  sources: { source: string; medium: string; visits: number; signups: number; paying: number }[];
  campaigns: { id: number; name: string; posts: number; clicksAllTime: number; signups: number; paying: number }[];
  landing: { pageId: number; title: string; slug: string; variantKey: string; visits: number; signups: number; rate: number | null; low: number | null; high: number | null }[];
  cac: Cac;
  attribution: "last-touch";
};

export type Cac = {
  operatingCostMicros: number;
  paidSpendMicros: number;
  newPayingCustomers: number;
  cacMicros: number | null;
  label: string;
  note: string;
};

const RECOMMENDATIONS: Partial<Record<`${StageKey}>${StageKey}`, string>> = {
  "visit>interest": "Most visitors leave without clicking anything. Test a clearer headline and call to action (a CTA or landing experiment) before sending more traffic.",
  "interest>registration": "People show interest but do not sign up. Check the sign-up form length, the promise next to it and what happens after the click.",
  "registration>trial": "Sign-ups do not start a trial or activate. Review onboarding: how fast a new user reaches the first useful result.",
  "trial>conversion": "Trials rarely turn into paying customers. Review pricing, the upgrade prompt and what trial users actually used.",
};

/** Stage-to-stage rates. Shown only when both counts are real and the earlier stage has at least 20; never estimated. */
export function computeTransitions(stages: Stage[]): Transition[] {
  const out: Transition[] = [];
  for (let i = 0; i < stages.length - 1; i++) {
    const a = stages[i]!;
    const b = stages[i + 1]!;
    const base = { from: a.key, to: b.key };
    if (b.key === "retention") {
      out.push({ ...base, rate: null, note: "Retention is renewals versus cancellations (see the retention panel)" });
    } else if (!a.comparable || !b.comparable) {
      out.push({ ...base, rate: null, note: "Different units (items versus visitors): no rate" });
    } else if (!a.real || !b.real || a.count === null || b.count === null) {
      out.push({ ...base, rate: null, note: NOT_ENOUGH_DATA });
    } else if (a.count < MIN_STAGE_SAMPLE) {
      out.push({ ...base, rate: null, note: `${NOT_ENOUGH_DATA} (needs at least ${MIN_STAGE_SAMPLE} in "${a.label}", has ${a.count})` });
    } else {
      out.push({ ...base, rate: b.count / a.count, note: "" });
    }
  }
  return out;
}

/** The comparable transition with the lowest pass-through rate (rates above 100% mean mixed sources and are skipped). */
export function biggestDropOff(transitions: Transition[]): JourneyReport["biggestDrop"] {
  const rated = transitions.filter((t) => t.rate !== null && t.rate <= 1);
  if (rated.length === 0) return null;
  const worst = rated.reduce((m, t) => (t.rate! < m.rate! ? t : m));
  const rec = RECOMMENDATIONS[`${worst.from}>${worst.to}`];
  if (!rec) return null;
  return { from: worst.from, to: worst.to, rate: worst.rate!, recommendation: `${rec} This is where the most is lost in the recorded data; it does not prove why.` };
}

export function computeCac(opts: { operatingCostMicros: number; newPayingCustomers: number; zeroBudget: boolean }): Cac {
  const { operatingCostMicros, newPayingCustomers } = opts;
  return {
    operatingCostMicros,
    paidSpendMicros: 0,
    newPayingCustomers,
    cacMicros: newPayingCustomers > 0 ? Math.round(operatingCostMicros / newPayingCustomers) : null,
    label: "CAC (operating cost only)",
    note:
      "Operating cost = AURA's own AI usage in this range; no paid acquisition is recorded" +
      (opts.zeroBudget ? " (zero-budget mode: paid spend is $0)" : " (AURA does not track paid spend, so none is included)") +
      ". It excludes people's time and tooling, so it understates the full cost of acquiring a customer.",
  };
}

const num = (v: unknown) => Number(v ?? 0);
const dayStr = (d: Date) => d.toISOString().slice(0, 10);

export async function journeyReport(db: Db, organizationId: number, opts: { productId?: number; from: Date; to: Date }): Promise<JourneyReport> {
  const { productId, from, to } = opts;
  const fromDay = dayStr(from);
  const toDay = dayStr(to);
  const [org] = await db.select({ zeroBudget: organizations.zeroBudget }).from(organizations).where(eq(organizations.id, organizationId));

  // 1. Market discovery
  const [ev] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(evidence)
    .where(and(eq(evidence.organizationId, organizationId), gte(evidence.collectedAt, from), lte(evidence.collectedAt, to), ...(productId ? [eq(evidence.productId, productId)] : [])));
  const [fd] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(findings)
    .where(and(eq(findings.organizationId, organizationId), gte(findings.createdAt, from), lte(findings.createdAt, to), ...(productId ? [eq(findings.productId, productId)] : [])));

  // 2. Awareness
  const postRows = await db
    .select({ metrics: posts.metrics })
    .from(posts)
    .where(and(eq(posts.organizationId, organizationId), eq(posts.status, "published"), gte(posts.publishedAt, from), lte(posts.publishedAt, to), ...(productId ? [eq(posts.productId, productId)] : [])))
    .limit(5000);
  const [pg] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(pages)
    .where(and(eq(pages.organizationId, organizationId), eq(pages.status, "published"), gte(pages.publishedAt, from), lte(pages.publishedAt, to), ...(productId ? [eq(pages.productId, productId)] : [])));
  let impressions: number | null = null;
  for (const r of postRows) {
    const v = r.metrics?.impressions;
    if (typeof v === "number" && Number.isFinite(v)) impressions = (impressions ?? 0) + v;
  }

  // 3. Visits
  const traffic = await db
    .select({ origin: trafficDaily.origin, visits: sql<number>`coalesce(sum(${trafficDaily.visits}), 0)::int`, rows: sql<number>`count(*)::int` })
    .from(trafficDaily)
    .where(and(eq(trafficDaily.organizationId, organizationId), gte(trafficDaily.day, fromDay), lte(trafficDaily.day, toDay), ...(productId ? [eq(trafficDaily.productId, productId)] : [])))
    .groupBy(trafficDaily.origin);
  const stat = async (metric: "landing_views" | "link_clicks") => {
    const [r] = await db
      .select({ v: sql<number>`coalesce(sum(${dailyStats.value}), 0)::int`, rows: sql<number>`count(*)::int` })
      .from(dailyStats)
      .where(and(eq(dailyStats.organizationId, organizationId), eq(dailyStats.metric, metric), gte(dailyStats.day, fromDay), lte(dailyStats.day, toDay), ...(productId ? [eq(dailyStats.productId, productId)] : [])));
    return { v: num(r?.v), has: num(r?.rows) > 0 };
  };
  const auraRows = traffic.find((t) => t.origin === "aura");
  const sdkRows = traffic.find((t) => t.origin === "sdk");
  const legacyViews = auraRows ? { v: 0, has: false } : await stat("landing_views");
  const visitCount = num(auraRows?.visits) + num(sdkRows?.visits) + legacyViews.v;
  const hasVisits = !!auraRows || !!sdkRows || legacyViews.has;
  const clicks = await stat("link_clicks");

  // 4-8. Conversions by kind (refunds are not events of a stage)
  const kindRows = await db
    .select({ kind: conversions.kind, n: sql<number>`count(*)::int` })
    .from(conversions)
    .where(and(eq(conversions.organizationId, organizationId), gte(conversions.occurredAt, from), lte(conversions.occurredAt, to), ...(productId ? [eq(conversions.productId, productId)] : [])))
    .groupBy(conversions.kind);
  const k = (kind: string) => num(kindRows.find((r) => r.kind === kind)?.n);
  const paying = k("purchase") + k("subscription") > 0 ? k("purchase") + k("subscription") : k("payment");
  const interest = clicks.v + k("download");
  const trial = Math.max(k("trial"), k("activation"));
  const hasConv = kindRows.length > 0;

  const stages: Stage[] = [
    { key: "discovery", label: "Market discovery", count: num(ev?.n), unit: "evidence items", detail: `${num(fd?.n)} findings from ${num(ev?.n)} pieces of evidence`, real: true, comparable: false },
    {
      key: "awareness",
      label: "Awareness",
      count: postRows.length + num(pg?.n),
      unit: "published posts and pages",
      detail: `${postRows.length} posts, ${num(pg?.n)} pages${impressions !== null ? `, ${impressions} impressions reported by platforms` : ", impressions not reported"}`,
      real: true,
      comparable: false,
    },
    { key: "visit", label: "Website visit", count: hasVisits ? visitCount : null, unit: "visits", detail: hasVisits ? `${num(auraRows?.visits) + legacyViews.v} on AURA pages, ${num(sdkRows?.visits)} from the tracking snippet` : "No visit counters in this range (add the snippet to your site)", real: hasVisits, comparable: true },
    { key: "interest", label: "Product interest", count: clicks.has || k("download") > 0 || hasConv ? interest : null, unit: "clicks and downloads", detail: `${clicks.v} tracked-link clicks, ${k("download")} downloads`, real: clicks.has || hasConv, comparable: true },
    { key: "registration", label: "Registration", count: hasConv ? k("signup") : null, unit: "sign-ups", detail: "Sign-up events", real: hasConv, comparable: true },
    { key: "trial", label: "Trial", count: hasConv ? trial : null, unit: "trials / activations", detail: `${k("trial")} trials, ${k("activation")} activations (the larger is used, so one person is not counted twice)`, real: hasConv, comparable: true },
    { key: "conversion", label: "Conversion", count: hasConv ? paying : null, unit: "paying customers (events)", detail: `${k("purchase")} purchases, ${k("subscription")} subscriptions${k("purchase") + k("subscription") === 0 ? `, ${k("payment")} payments` : ""}`, real: hasConv, comparable: true },
    { key: "retention", label: "Retention", count: hasConv ? k("renewal") : null, unit: "renewals", detail: `${k("renewal")} renewals, ${k("cancellation")} cancellations`, real: hasConv, comparable: true },
  ];
  const transitions = computeTransitions(stages);
  const renewals = k("renewal");
  const cancellations = k("cancellation");
  const retention = {
    renewals,
    cancellations,
    renewalShare: renewals + cancellations >= MIN_STAGE_SAMPLE ? wilsonInterval(renewals, renewals + cancellations) : null,
    note: renewals + cancellations >= MIN_STAGE_SAMPLE ? "Share of renewal and cancellation events that were renewals (Wilson 95% interval)." : `${NOT_ENOUGH_DATA} (needs at least ${MIN_STAGE_SAMPLE} renewal and cancellation events)`,
  };

  // Traffic sources (last-touch: conversions carry the utm of the touch that preceded them)
  const srcTraffic = await db
    .select({ source: trafficDaily.source, medium: trafficDaily.medium, visits: sql<number>`sum(${trafficDaily.visits})::int` })
    .from(trafficDaily)
    .where(and(eq(trafficDaily.organizationId, organizationId), gte(trafficDaily.day, fromDay), lte(trafficDaily.day, toDay), ...(productId ? [eq(trafficDaily.productId, productId)] : [])))
    .groupBy(trafficDaily.source, trafficDaily.medium);
  const srcConv = await db
    .select({ source: conversions.utmSource, medium: conversions.utmMedium, kind: conversions.kind, n: sql<number>`count(*)::int` })
    .from(conversions)
    .where(and(eq(conversions.organizationId, organizationId), gte(conversions.occurredAt, from), lte(conversions.occurredAt, to), inArray(conversions.kind, ["signup", "purchase", "subscription"]), ...(productId ? [eq(conversions.productId, productId)] : [])))
    .groupBy(conversions.utmSource, conversions.utmMedium, conversions.kind);
  const srcMap = new Map<string, JourneyReport["sources"][number]>();
  const row = (source: string, medium: string) => {
    const key = `${source.toLowerCase()}|${medium.toLowerCase()}`;
    let r = srcMap.get(key);
    if (!r) srcMap.set(key, (r = { source: source.toLowerCase() || "(direct / none)", medium: medium.toLowerCase(), visits: 0, signups: 0, paying: 0 }));
    return r;
  };
  for (const t of srcTraffic) row(t.source, t.medium).visits += num(t.visits);
  for (const c of srcConv) {
    const r = row(c.source, c.medium);
    if (c.kind === "signup") r.signups += num(c.n);
    else r.paying += num(c.n);
  }
  const sources = [...srcMap.values()].sort((a, b) => b.visits - a.visits || b.signups - a.signups).slice(0, 30);

  // Campaign effectiveness: campaign -> posts -> clicks -> conversions
  const camps = await db
    .select({ id: campaigns.id, name: campaigns.name })
    .from(campaigns)
    .where(and(eq(campaigns.organizationId, organizationId), ...(productId ? [eq(campaigns.productId, productId)] : [])));
  const campRows: JourneyReport["campaigns"] = [];
  if (camps.length) {
    const campPosts = await db
      .select({ id: posts.id, campaignId: posts.campaignId })
      .from(posts)
      .where(and(eq(posts.organizationId, organizationId), inArray(posts.campaignId, camps.map((c) => c.id)), eq(posts.status, "published")));
    const postIds = campPosts.map((p) => p.id);
    const clickRows = postIds.length
      ? await db
          .select({ postId: trackedLinks.postId, clicks: sql<number>`sum(${trackedLinks.clicks})::int` })
          .from(trackedLinks)
          .where(and(eq(trackedLinks.organizationId, organizationId), inArray(trackedLinks.postId, postIds)))
          .groupBy(trackedLinks.postId)
      : [];
    const convRows = postIds.length
      ? await db
          .select({ postId: conversions.postId, kind: conversions.kind, n: sql<number>`count(*)::int` })
          .from(conversions)
          .where(and(eq(conversions.organizationId, organizationId), inArray(conversions.postId, postIds), gte(conversions.occurredAt, from), lte(conversions.occurredAt, to), inArray(conversions.kind, ["signup", "purchase", "subscription"])))
          .groupBy(conversions.postId, conversions.kind)
      : [];
    for (const c of camps) {
      const ids = new Set(campPosts.filter((p) => p.campaignId === c.id).map((p) => p.id));
      const sumK = (kinds: string[]) => convRows.filter((r) => r.postId !== null && ids.has(r.postId) && kinds.includes(r.kind)).reduce((a, r) => a + num(r.n), 0);
      campRows.push({
        id: c.id,
        name: c.name,
        posts: ids.size,
        clicksAllTime: clickRows.filter((r) => r.postId !== null && ids.has(r.postId)).reduce((a, r) => a + num(r.clicks), 0),
        signups: sumK(["signup"]),
        paying: sumK(["purchase", "subscription"]),
      });
    }
    campRows.sort((a, b) => b.signups + b.paying - (a.signups + a.paying) || b.clicksAllTime - a.clicksAllTime);
  }

  // Landing page performance
  const landingPages = await db
    .select({ id: pages.id, title: pages.title, slug: pages.slug, variantKey: pages.variantKey })
    .from(pages)
    .where(and(eq(pages.organizationId, organizationId), eq(pages.kind, "landing"), ...(productId ? [eq(pages.productId, productId)] : [])));
  const landing: JourneyReport["landing"] = [];
  if (landingPages.length) {
    const ids = landingPages.map((p) => p.id);
    const v = await db
      .select({ pageId: trafficDaily.pageId, visits: sql<number>`sum(${trafficDaily.visits})::int` })
      .from(trafficDaily)
      .where(and(eq(trafficDaily.organizationId, organizationId), inArray(trafficDaily.pageId, ids), gte(trafficDaily.day, fromDay), lte(trafficDaily.day, toDay)))
      .groupBy(trafficDaily.pageId);
    const s = await db
      .select({ pageId: conversions.pageId, n: sql<number>`count(*)::int` })
      .from(conversions)
      .where(and(eq(conversions.organizationId, organizationId), eq(conversions.kind, "signup"), inArray(conversions.pageId, ids), gte(conversions.occurredAt, from), lte(conversions.occurredAt, to)))
      .groupBy(conversions.pageId);
    for (const p of landingPages) {
      const visits = num(v.find((r) => r.pageId === p.id)?.visits);
      const signups = num(s.find((r) => r.pageId === p.id)?.n);
      if (visits === 0 && signups === 0) continue;
      const w = visits > 0 && signups <= visits ? wilsonInterval(signups, visits) : null;
      landing.push({ pageId: p.id, title: p.title, slug: p.slug, variantKey: p.variantKey, visits, signups, rate: w?.rate ?? null, low: w?.low ?? null, high: w?.high ?? null });
    }
    landing.sort((a, b) => b.visits - a.visits);
  }

  // CAC: operating cost only
  const [cost] = await db
    .select({ micros: sql<number>`coalesce(sum(${aiUsage.costMicros}), 0)::float8` })
    .from(aiUsage)
    .where(and(eq(aiUsage.organizationId, organizationId), inArray(aiUsage.status, ["reserved", "ok", "error"]), gte(aiUsage.createdAt, from), lte(aiUsage.createdAt, to), ...(productId ? [eq(aiUsage.productId, productId)] : [])));
  const cac = computeCac({ operatingCostMicros: Math.round(num(cost?.micros)), newPayingCustomers: paying, zeroBudget: org?.zeroBudget ?? true });

  return { from: fromDay, to: toDay, productId: productId ?? null, stages, transitions, biggestDrop: biggestDropOff(transitions), retention, sources, campaigns: campRows, landing, cac, attribution: "last-touch" };
}
