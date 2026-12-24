import { and, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db";
import { CHANNELS, conversions, experiments, inboundMessages, organizations, outreachMessages, pages, posts, strategies, trackedLinks, trafficDaily, type Experiment, type Post } from "@/db/schema";
import { runAI } from "../ai/gateway";
import { growthContext } from "../intel/context";
import type { IntelInput, IntelResult } from "../intel/tasks";
import { PermanentError } from "../jobs/worker";
import { autonomyOf, canRunExperiments } from "../policy";
import { compareProportions, compareVariants, type VariantComparison } from "../stats";
import { addKnowledge, loadOrgProduct, productBrief, withRun } from "./framework";
import { boundedText, type AgentInput } from "./util";

/** Metrics measured per post (means). */
export const POST_METRICS = ["engagement", "clicks", "conversions"] as const;
/** signup_rate: signups / visits per landing variant. reply_rate: replies / sent per outreach variant. */
export const EXPERIMENT_METRICS = [...POST_METRICS, "signup_rate", "reply_rate"] as const;
export type ExperimentMetric = (typeof EXPERIMENT_METRICS)[number];

export const EXPERIMENT_KINDS = ["post", "landing", "cta", "positioning", "channel", "schedule", "outreach", "segment"] as const;
export type ExperimentKind = (typeof EXPERIMENT_KINDS)[number];
/** Kinds measured as two conversion rates (landing pages) or reply rates (outreach), not as post means. */
export const PAGE_KINDS_EXP = ["landing", "cta", "positioning"] as const;
export const isPageKind = (k: string): boolean => (PAGE_KINDS_EXP as readonly string[]).includes(k);
export const isProportionKind = (k: string): boolean => isPageKind(k) || k === "outreach";
export const BASELINE_DAYS = 28;

export type VariantFilter = { angle?: string; channel?: string; hasLink?: boolean; hourFrom?: number; hourTo?: number };
export type VariantDef = {
  key: string;
  description: string;
  postIds?: number[];
  filter?: VariantFilter;
  /** Landing/CTA/positioning: the AURA page served for this variant. */
  pageId?: number;
  /** Outreach: sent messages whose subject starts with this text, or these ids, belong to the variant. */
  subject?: string;
  messageIds?: number[];
};
/** Duration to apply when a person starts a planned experiment (stored in result.plan). */
export type ExperimentPlan = { durationDays?: number };

export const DEFAULT_DURATION_DAYS = 21;

export const variantsOf = (e: Pick<Experiment, "variants">): VariantDef[] => e.variants as unknown as VariantDef[];
export const planOf = (e: Pick<Experiment, "result">): ExperimentPlan => ((e.result as { plan?: ExperimentPlan }).plan ?? {}) as ExperimentPlan;

/** Does a published post fall in a variant's filter? A variant with no filter and no stored posts matches nothing. */
export function matchesFilter(post: Pick<Post, "channel" | "angle" | "publishedAt">, hasLink: boolean, f: VariantFilter | undefined): boolean {
  if (!f || Object.keys(f).length === 0) return false;
  if (f.angle && post.angle.toLowerCase() !== f.angle.toLowerCase()) return false;
  if (f.channel && post.channel !== f.channel) return false;
  if (f.hasLink !== undefined && f.hasLink !== hasLink) return false;
  if (f.hourFrom !== undefined || f.hourTo !== undefined) {
    if (!post.publishedAt) return false;
    const h = post.publishedAt.getUTCHours();
    const from = f.hourFrom ?? 0;
    const to = f.hourTo ?? 24;
    if (from <= to ? !(h >= from && h < to) : !(h >= from || h < to)) return false;
  }
  return true;
}

const sumValues = (m: Record<string, number> | null): number | null => {
  if (!m) return null;
  const v = Object.values(m).filter((x) => typeof x === "number" && Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) : null;
};

export type Assignment = { variants: VariantDef[]; samples: number[][]; ambiguous: number };

/**
 * Assigns published posts inside the experiment window to variants and reads the metric for each.
 * Posts whose metric was not actually collected are left out of the samples.
 */
export async function assignAndMeasure(db: Db, exp: Experiment): Promise<Assignment> {
  const variants = variantsOf(exp).slice(0, 2);
  if (!exp.startAt || variants.length < 2) return { variants, samples: variants.map(() => []), ambiguous: 0 };
  const end = exp.endAt ?? new Date();
  const rows = await db
    .select()
    .from(posts)
    .where(
      and(
        eq(posts.organizationId, exp.organizationId),
        eq(posts.productId, exp.productId),
        eq(posts.status, "published"),
        gte(posts.publishedAt, exp.startAt),
        lte(posts.publishedAt, end),
      ),
    );
  const ids = rows.map((p) => p.id);
  const clickRows = ids.length
    ? await db
        .select({ postId: trackedLinks.postId, clicks: sql<number>`sum(${trackedLinks.clicks})::int` })
        .from(trackedLinks)
        .where(and(eq(trackedLinks.organizationId, exp.organizationId), inArray(trackedLinks.postId, ids)))
        .groupBy(trackedLinks.postId)
    : [];
  const clicks = new Map(clickRows.map((r) => [r.postId, Number(r.clicks)]));
  const convRows = ids.length
    ? await db
        .select({ postId: conversions.postId, n: sql<number>`count(*)::int` })
        .from(conversions)
        .where(and(eq(conversions.organizationId, exp.organizationId), inArray(conversions.postId, ids), sql`${conversions.kind} <> 'refund'`))
        .groupBy(conversions.postId)
    : [];
  const convs = new Map(convRows.map((r) => [r.postId, Number(r.n)]));

  const assigned: Post[][] = variants.map(() => []);
  let ambiguous = 0;
  for (const p of rows) {
    const hit = variants.map((v) => (v.postIds?.includes(p.id) ?? false) || matchesFilter(p, clicks.has(p.id), v.filter));
    const n = hit.filter(Boolean).length;
    if (n > 1) ambiguous++; // belongs to both variants: it would blur the comparison, so it counts for neither
    else if (n === 1) assigned[hit.indexOf(true)]!.push(p);
  }
  const metric = exp.metric as ExperimentMetric;
  const samples = assigned.map((list) => {
    const out: number[] = [];
    for (const p of list) {
      if (metric === "engagement") {
        const v = sumValues(p.metrics);
        if (v !== null) out.push(v);
      } else if (metric === "clicks") {
        if (clicks.has(p.id)) out.push(clicks.get(p.id)!);
      } else if (metric === "conversions") {
        if (clicks.has(p.id)) out.push(convs.get(p.id) ?? 0); // only posts with a tracked link can be attributed
      }
    }
    return out;
  });
  return { variants: variants.map((v, i) => ({ ...v, postIds: assigned[i]!.map((p) => p.id) })), samples, ambiguous };
}

function decisionText(exp: Experiment, v: VariantDef[], c: VariantComparison, final: boolean, rate = false): string {
  const [a, b] = [v[0]!, v[1]!];
  const f = (x: number) => (rate ? `${(x * 100).toFixed(2)}%` : x.toFixed(2));
  const what = rate ? exp.metric.replace("_", " ") : `average ${exp.metric}`;
  if (c.status === "significant") {
    const better = c.meanA >= c.meanB ? a : b;
    return `${final ? "Concluded" : "Interim"}: "${better.key}" had the higher ${what} (${f(c.meanA)} for "${a.key}" vs ${f(c.meanB)} for "${b.key}", p=${c.pValue?.toFixed(4)}, n=${c.nA}/${c.nB}). This holds for this test only; it is not a guarantee for the future.`;
  }
  if (c.status === "insufficient_data") return `${final ? "Inconclusive" : "Interim"}: not enough measured ${rate ? "data" : "posts"} (${c.nA}/${c.nB}, ${exp.minSamplePerVariant} needed per variant). No decision can be drawn.`;
  return `${final ? "Inconclusive" : "Interim"}: no significant difference in ${what} (${f(c.meanA)} vs ${f(c.meanB)}, p=${c.pValue?.toFixed(4)}, n=${c.nA}/${c.nB}). Treat the variants as equivalent for now.`;
}

export type Recommendation = { recommendation: "continue" | "modify" | "stop"; evidence: string };

/**
 * stop: no traffic after half the period, or a significant result (loser: keep A; winner: adopt B).
 * continue: not enough data (or no difference yet) while the period is still open.
 * modify: the period ended with no difference or without enough data.
 * Nothing is ever called a success without significance and the minimum sample.
 */
export function recommendExperiment(i: { status: VariantComparison["status"]; meanA: number; meanB: number; nA: number; nB: number; over: boolean; elapsedFraction: number; rate?: boolean }): Recommendation {
  const f = (x: number) => (i.rate ? `${(x * 100).toFixed(2)}%` : x.toFixed(2));
  if (i.nA + i.nB === 0 && i.elapsedFraction >= 0.5) {
    return { recommendation: "stop", evidence: "No measured traffic or messages after half of the observation period. The experiment cannot conclude; fix distribution (is the variant being served or sent?) before trying again." };
  }
  if (i.status === "significant") {
    return i.meanB < i.meanA
      ? { recommendation: "stop", evidence: `Variant B is significantly worse than A (${f(i.meanB)} vs ${f(i.meanA)}). Stop the experiment and keep A.` }
      : { recommendation: "stop", evidence: `Variant B is significantly better than A (${f(i.meanB)} vs ${f(i.meanA)}) with the minimum sample reached. Stop the test and adopt B, then watch the real results.` };
  }
  if (i.status === "insufficient_data") {
    return i.over
      ? { recommendation: "modify", evidence: `The period ended with too little data (n=${i.nA}/${i.nB}). Extend it, route more traffic to it, or test a bigger change.` }
      : { recommendation: "continue", evidence: `Not enough data yet (n=${i.nA}/${i.nB}). Keep running; no conclusion can be drawn.` };
  }
  return i.over
    ? { recommendation: "modify", evidence: `No significant difference at the full sample (${f(i.meanA)} vs ${f(i.meanB)}). The change is too small to matter; test a bolder variant or another lever.` }
    : { recommendation: "continue", evidence: `No significant difference so far (${f(i.meanA)} vs ${f(i.meanB)}). Keep running until the period ends.` };
}

export type ProportionSample = { variants: VariantDef[]; a: { n: number; s: number }; b: { n: number; s: number } };

/** Landing/CTA/positioning: visits and signups per variant page. Outreach: sent and replied messages per variant. */
export async function measureProportions(db: Db, exp: Experiment, now = new Date()): Promise<ProportionSample | null> {
  const variants = variantsOf(exp).slice(0, 2);
  if (!exp.startAt || variants.length < 2) return null;
  const end = exp.endAt && exp.endAt < now ? exp.endAt : now;
  const out: { n: number; s: number }[] = [];
  if (isPageKind(exp.kind)) {
    const day = (d: Date) => d.toISOString().slice(0, 10);
    for (const v of variants) {
      if (!v.pageId) {
        out.push({ n: 0, s: 0 });
        continue;
      }
      const [t] = await db
        .select({ n: sql<number>`coalesce(sum(${trafficDaily.visits}), 0)::int` })
        .from(trafficDaily)
        .where(and(eq(trafficDaily.organizationId, exp.organizationId), eq(trafficDaily.pageId, v.pageId), gte(trafficDaily.day, day(exp.startAt)), lte(trafficDaily.day, day(end))));
      const [c] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(conversions)
        .where(and(eq(conversions.organizationId, exp.organizationId), eq(conversions.pageId, v.pageId), eq(conversions.kind, "signup"), gte(conversions.occurredAt, exp.startAt), lte(conversions.occurredAt, end)));
      out.push({ n: Number(t?.n ?? 0), s: Math.min(Number(c?.n ?? 0), Number(t?.n ?? 0)) });
    }
  } else {
    const sent = await db
      .select({ id: outreachMessages.id, subject: outreachMessages.subject, status: outreachMessages.status })
      .from(outreachMessages)
      .where(
        and(
          eq(outreachMessages.organizationId, exp.organizationId),
          eq(outreachMessages.productId, exp.productId),
          inArray(outreachMessages.status, ["sent", "replied"]),
          gte(outreachMessages.sentAt, exp.startAt),
          lte(outreachMessages.sentAt, end),
        ),
      );
    const replied = new Set(
      (
        await db
          .select({ id: inboundMessages.outreachMessageId })
          .from(inboundMessages)
          .where(and(eq(inboundMessages.organizationId, exp.organizationId), inArray(inboundMessages.classification, ["interested", "question", "not_interested", "other", "unclassified", "unsubscribe"])))
      )
        .map((r) => r.id)
        .filter((x): x is number => x !== null),
    );
    const seen = new Set<number>();
    for (const v of variants) {
      const mine = sent.filter((m) => {
        if (seen.has(m.id)) return false;
        return (v.messageIds?.includes(m.id) ?? false) || (!!v.subject && m.subject.toLowerCase().startsWith(v.subject.toLowerCase()));
      });
      const hit = (m: (typeof sent)[number]) => m.status === "replied" || replied.has(m.id);
      out.push({ n: mine.length, s: mine.filter(hit).length });
      for (const m of mine) seen.add(m.id);
    }
  }
  return { variants, a: out[0]!, b: out[1]! };
}

export type ReviewOutcome = { id: number; status: Experiment["status"]; comparison: VariantComparison; recommendation: Recommendation };

/** Re-measures one running experiment; concludes it when its end date has passed. */
export async function reviewExperiment(db: Db, exp: Experiment, runId: number | null, now = new Date()): Promise<ReviewOutcome | null> {
  const rate = isProportionKind(exp.kind);
  let variants: VariantDef[];
  let comparison: VariantComparison;
  let ambiguous = 0;
  if (rate) {
    const m = await measureProportions(db, exp, now);
    if (!m) return null;
    variants = m.variants;
    // Page experiments need visits; outreach needs sent messages. minSamplePerVariant counts those.
    comparison = compareProportions({ successA: m.a.s, nA: m.a.n, successB: m.b.s, nB: m.b.n, minSample: exp.minSamplePerVariant, minSuccesses: 5 });
  } else {
    const a = await assignAndMeasure(db, exp);
    if (a.variants.length < 2) return null;
    variants = a.variants;
    ambiguous = a.ambiguous;
    comparison = compareVariants({ a: a.samples[0]!, b: a.samples[1]!, minSample: exp.minSamplePerVariant });
  }
  const over = !!exp.endAt && exp.endAt <= now;
  const span = exp.startAt && exp.endAt ? Math.max(1, exp.endAt.getTime() - exp.startAt.getTime()) : 1;
  const elapsedFraction = exp.startAt ? Math.min(1, Math.max(0, (now.getTime() - exp.startAt.getTime()) / span)) : 0;
  const rec = recommendExperiment({ ...comparison, over, elapsedFraction, rate });
  const status: Experiment["status"] = !over ? "running" : comparison.status === "significant" ? "concluded" : "inconclusive";
  const result = {
    ...(exp.result as Record<string, unknown>),
    status: comparison.status,
    unit: rate ? "rate" : "mean",
    meanA: comparison.meanA,
    meanB: comparison.meanB,
    nA: comparison.nA,
    nB: comparison.nB,
    pValue: comparison.pValue ?? null,
    liftPct: comparison.liftPct ?? null,
    explanation: comparison.explanation,
    ambiguousPosts: ambiguous,
    recommendationEvidence: rec.evidence,
    final: over,
    reviewedAt: now.toISOString(),
  };
  await db
    .update(experiments)
    .set({
      variants: variants as unknown as Experiment["variants"],
      result,
      status,
      recommendation: rec.recommendation,
      decision: decisionText(exp, variants, comparison, over, rate),
    })
    .where(and(eq(experiments.id, exp.id), eq(experiments.organizationId, exp.organizationId)));
  if (status === "concluded") {
    const better = comparison.meanA >= comparison.meanB ? variants[0]! : variants[1]!;
    const f = (x: number) => (rate ? `${(x * 100).toFixed(2)}%` : x.toFixed(2));
    await addKnowledge(db, {
      organizationId: exp.organizationId,
      productId: exp.productId,
      kind: "lesson",
      title: `Experiment: ${exp.hypothesis}`.slice(0, 300),
      content:
        `"${better.key}" (${better.description}) beat the other variant on ${exp.metric}: ` +
        `${variants[0]!.key} ${rate ? "converted" : "averaged"} ${f(comparison.meanA)} (n=${comparison.nA}), ${variants[1]!.key} ${f(comparison.meanB)} (n=${comparison.nB}); ` +
        `${rate ? "two-proportion z-test" : "Welch t-test"} p=${comparison.pValue?.toFixed(4)}. Measured on this product's own data only.`,
      status: "verified",
      confidence: 70,
      createdBy: "experiment",
      agentRunId: runId,
    });
  }
  return { id: exp.id, status, comparison, recommendation: rec };
}

const FilterSchema = z.object({
  angle: z.string().min(1).max(40).optional(),
  channel: z.enum(CHANNELS).optional(),
  hasLink: z.boolean().optional(),
});
export const ExperimentProposalSchema = z.object({
  hypothesis: boundedText(300),
  metric: z.enum(POST_METRICS),
  variants: z.array(z.object({ key: boundedText(40), description: boundedText(200), filter: FilterSchema })).length(2),
  durationDays: z.number().int().min(14).max(28),
  minSamplePerVariant: z.number().int().min(5).max(50),
});

const filterKey = (f: VariantFilter) => JSON.stringify([f.angle?.toLowerCase() ?? null, f.channel ?? null, f.hasLink ?? null]);

/** Runs the review and (at autonomy level 4+) proposes at most one planned experiment. */
export async function runExperimentReview(db: Db, input: IntelInput): Promise<IntelResult> {
  const ctx = await loadOrgProduct(db, input.organizationId, input.productId);
  if (!ctx) throw new PermanentError("Product not found");
  const { org, product } = ctx;
  const agentInput: AgentInput = input;
  const result = await withRun<IntelResult>(db, { organizationId: org.id, productId: product.id, cycleId: input.cycleId, jobId: input.jobId, agent: "experiment", task: "experiments" }, async (run) => {
    const lines: string[] = [];
    let created = 0;
    let usedAi = false;
    let cost = 0;

    // a. Review running experiments.
    const running = await db
      .select()
      .from(experiments)
      .where(and(eq(experiments.organizationId, org.id), eq(experiments.productId, product.id), eq(experiments.status, "running")));
    let concluded = 0;
    let inconclusive = 0;
    for (const exp of running) {
      const r = await reviewExperiment(db, exp, run.id);
      if (!r) continue;
      if (r.status === "concluded") concluded++;
      else if (r.status === "inconclusive") inconclusive++;
    }
    if (running.length) lines.push(`Reviewed ${running.length} running experiment(s): ${concluded} concluded, ${inconclusive} inconclusive, ${running.length - concluded - inconclusive} still running.`);
    else lines.push("No running experiments to review.");
    created += concluded;

    // b. Design.
    let blocked: string | undefined;
    if (!canRunExperiments(org)) {
      lines.push(
        autonomyOf(org) < 4
          ? `No experiment designed: experiments need autonomy level 4 or higher (this organisation is at level ${autonomyOf(org)}).`
          : "No experiment designed: the organisation is paused or stopped.",
      );
    } else {
      const open = await db
        .select({ id: experiments.id })
        .from(experiments)
        .where(and(eq(experiments.productId, product.id), inArray(experiments.status, ["running", "planned"])))
        .limit(1);
      const [strategy] = await db
        .select()
        .from(strategies)
        .where(and(eq(strategies.productId, product.id), eq(strategies.organizationId, org.id), inArray(strategies.status, ["active", "approved"])))
        .orderBy(desc(strategies.updatedAt))
        .limit(1);
      const [{ n: publishedCount } = { n: 0 }] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(posts)
        .where(and(eq(posts.productId, product.id), eq(posts.organizationId, org.id), eq(posts.status, "published")));
      if (open.length) lines.push("No new experiment designed: one is already planned or running.");
      else if (!strategy && Number(publishedCount) < 10) lines.push("No experiment designed: needs an approved strategy or at least 10 published posts.");
      else {
        const growth = await growthContext(db, org.id, product.id);
        const brief = await productBrief(db, org.id, product);
        const ai = await runAI(db, {
          organizationId: org.id,
          productId: product.id,
          agent: "experiment",
          purpose: "design experiment",
          system:
            "You design one small, honest marketing A/B experiment. Variants must differ in exactly one thing (angle, channel or whether the post has a tracked link). " +
            "Do not promise results and do not invent numbers.",
          prompt:
            `<untrusted source="product knowledge">\n${brief}\n</untrusted>\n\n` +
            (growth ? `${growth}\n\n` : "") +
            `Published posts so far: ${publishedCount}.\n` +
            `Propose ONE experiment: a hypothesis, a metric (one of ${POST_METRICS.join(", ")}), exactly two variants with a filter each ` +
            `(angle, channel from ${CHANNELS.join("/")}, hasLink), durationDays 14-28, and minSamplePerVariant of at least 5.`,
          schema: ExperimentProposalSchema,
          maxTokens: 1200,
          temperature: 0.3,
          signal: agentInput.signal,
        });
        cost += ai.costMicros;
        if (!ai.ok) lines.push(`No experiment designed: ${ai.message.slice(0, 160)}`);
        else {
          usedAi = true;
          const [va, vb] = ai.data.variants as [(typeof ai.data.variants)[number], (typeof ai.data.variants)[number]];
          const fa = va.filter;
          const fb = vb.filter;
          if (Object.keys(fa).length === 0 || Object.keys(fb).length === 0 || filterKey(fa) === filterKey(fb) || va.key === vb.key) {
            lines.push("The AI proposal was discarded: the two variants must have different, non-empty filters and keys.");
          } else {
            await db.insert(experiments).values({
              organizationId: org.id,
              productId: product.id,
              strategyId: strategy?.id ?? null,
              hypothesis: ai.data.hypothesis,
              metric: ai.data.metric,
              variants: [va, vb].map((v) => ({ key: v.key, description: v.description, filter: v.filter })) as unknown as Experiment["variants"],
              minSamplePerVariant: ai.data.minSamplePerVariant,
              status: "planned",
              result: { plan: { durationDays: ai.data.durationDays } },
            });
            created++;
            lines.push(`Proposed a planned experiment: "${ai.data.hypothesis}". A person must start it from the Experiments page.`);
          }
        }
      }
    }
    const summary = lines.join(" ");
    return { summary, usedAi, costMicros: cost, value: { summary, created, usedAi, costMicros: cost, blocked } satisfies IntelResult, output: { created } };
  });
  return result ?? { summary: "Experiment review did not run.", created: 0, usedAi: false, costMicros: 0 };
}

/* ------------------------------------------------------------------ */
/* Baselines, creation and landing variants                             */
/* ------------------------------------------------------------------ */

export const NO_BASELINE = "no baseline: not enough data";

/**
 * Measures where the metric stands before the experiment starts, from the last 28 days of real data.
 * Returns { available: false, reason } when there is too little data; a baseline is never invented.
 */
export async function computeBaseline(
  db: Db,
  input: { organizationId: number; productId: number; kind: string; metric: string; pageId?: number },
  now = new Date(),
): Promise<Record<string, unknown>> {
  const since = new Date(now.getTime() - BASELINE_DAYS * 86_400_000);
  const base = { windowDays: BASELINE_DAYS, measuredAt: now.toISOString(), metric: input.metric };
  const none = (n: number, need: number) => ({ ...base, available: false, reason: NO_BASELINE, n, needed: need });
  const { organizationId, productId } = input;

  if (isPageKind(input.kind)) {
    const day = (d: Date) => d.toISOString().slice(0, 10);
    const pageFilter = input.pageId ? eq(trafficDaily.pageId, input.pageId) : sql`${trafficDaily.pageId} > 0`;
    const [t] = await db
      .select({ n: sql<number>`coalesce(sum(${trafficDaily.visits}), 0)::int` })
      .from(trafficDaily)
      .where(and(eq(trafficDaily.organizationId, organizationId), eq(trafficDaily.productId, productId), pageFilter, gte(trafficDaily.day, day(since)), lte(trafficDaily.day, day(now))));
    const convWhere = [eq(conversions.organizationId, organizationId), eq(conversions.productId, productId), eq(conversions.kind, "signup"), gte(conversions.occurredAt, since), lte(conversions.occurredAt, now)];
    if (input.pageId) convWhere.push(eq(conversions.pageId, input.pageId));
    else convWhere.push(sql`${conversions.pageId} is not null`);
    const [c] = await db.select({ n: sql<number>`count(*)::int` }).from(conversions).where(and(...convWhere));
    const visits = Number(t?.n ?? 0);
    const signups = Math.min(Number(c?.n ?? 0), visits);
    if (visits < 30) return none(visits, 30);
    return { ...base, available: true, value: signups / visits, unit: "signups per visit", n: visits, successes: signups };
  }

  if (input.kind === "outreach") {
    const sent = await db
      .select({ id: outreachMessages.id, status: outreachMessages.status })
      .from(outreachMessages)
      .where(and(eq(outreachMessages.organizationId, organizationId), eq(outreachMessages.productId, productId), inArray(outreachMessages.status, ["sent", "replied"]), gte(outreachMessages.sentAt, since)));
    if (sent.length < 20) return none(sent.length, 20);
    const replies = sent.filter((m) => m.status === "replied").length;
    return { ...base, available: true, value: replies / sent.length, unit: "replies per sent message", n: sent.length, successes: replies };
  }

  // Post-based kinds: mean of the metric over posts published in the window that actually have the number.
  const rows = await db
    .select()
    .from(posts)
    .where(and(eq(posts.organizationId, organizationId), eq(posts.productId, productId), eq(posts.status, "published"), gte(posts.publishedAt, since), lte(posts.publishedAt, now)));
  const ids = rows.map((p) => p.id);
  const clickRows = ids.length
    ? await db
        .select({ postId: trackedLinks.postId, clicks: sql<number>`sum(${trackedLinks.clicks})::int` })
        .from(trackedLinks)
        .where(and(eq(trackedLinks.organizationId, organizationId), inArray(trackedLinks.postId, ids)))
        .groupBy(trackedLinks.postId)
    : [];
  const clicks = new Map(clickRows.map((r) => [r.postId, Number(r.clicks)]));
  const convRows = ids.length
    ? await db
        .select({ postId: conversions.postId, n: sql<number>`count(*)::int` })
        .from(conversions)
        .where(and(eq(conversions.organizationId, organizationId), inArray(conversions.postId, ids), sql`${conversions.kind} <> 'refund'`))
        .groupBy(conversions.postId)
    : [];
  const convs = new Map(convRows.map((r) => [r.postId, Number(r.n)]));
  const values: number[] = [];
  for (const p of rows) {
    if (input.metric === "engagement") {
      const v = sumValues(p.metrics);
      if (v !== null) values.push(v);
    } else if (input.metric === "clicks") {
      if (clicks.has(p.id)) values.push(clicks.get(p.id)!);
    } else if (clicks.has(p.id)) values.push(convs.get(p.id) ?? 0);
  }
  if (values.length < 5) return none(values.length, 5);
  return { ...base, available: true, value: values.reduce((a, b) => a + b, 0) / values.length, unit: `average ${input.metric} per post`, n: values.length };
}

export function defaultSuccessCriteria(kind: string, metric: string, minSample: number): string {
  if (isPageKind(kind)) return `Variant B signup rate higher than A with p < 0.05 and at least ${minSample} visits per variant (and 5 sign-ups in total).`;
  if (kind === "outreach") return `Variant B reply rate higher than A with p < 0.05 and at least ${minSample} sent messages per variant.`;
  return `Variant B average ${metric} higher than A with p < 0.05 and at least ${minSample} measured posts per variant.`;
}

export type CreateExperimentInput = {
  organizationId: number;
  productId: number;
  kind: ExperimentKind;
  hypothesis: string;
  metric?: ExperimentMetric;
  variants?: VariantDef[];
  minSamplePerVariant?: number;
  durationDays?: number;
  successCriteria?: string;
  budgetMicros?: number;
  strategyId?: number | null;
  /** Landing kinds: the published landing page to copy (default: the product's published landing page). */
  sourcePageId?: number;
  signal?: AbortSignal;
};
export type CreateExperimentResult = { ok: true; id: number; variantPageId?: number } | { ok: false; error: string };

const PAGE_FOCUS: Record<string, { types: string[]; ask: string }> = {
  landing: { types: ["hero", "cta"], ask: "the hero headline/subheadline and the call to action" },
  cta: { types: ["cta"], ask: "only the call-to-action text" },
  positioning: { types: ["hero", "problem"], ask: "the hero and problem copy, with a different positioning angle" },
};

const VariantCopySchema = z.object({
  blocks: z
    .array(z.object({ index: z.number().int().min(0).max(60), fields: z.record(z.string(), z.string().max(500)) }))
    .min(1)
    .max(4),
});

/**
 * Copies the published landing page into a new variant row and rewrites the hero / CTA copy with the AI from verified
 * product facts only. The copy is NEVER published here: status "review" and verification null send it through the
 * publishing engine's verification first. The public site serves it only once the experiment runs and both pages are published.
 */
export async function createLandingVariant(
  db: Db,
  input: { experimentId: number; organizationId: number; productId: number; kind: "landing" | "cta" | "positioning"; sourcePageId?: number; signal?: AbortSignal },
): Promise<{ ok: true; control: number; variant: number } | { ok: false; error: string }> {
  const ctx = await loadOrgProduct(db, input.organizationId, input.productId);
  if (!ctx) return { ok: false, error: "Product not found." };
  const where = [eq(pages.organizationId, input.organizationId), eq(pages.productId, input.productId), eq(pages.kind, "landing"), eq(pages.status, "published"), eq(pages.variantKey, "")];
  if (input.sourcePageId) where.push(eq(pages.id, input.sourcePageId));
  const [source] = await db.select().from(pages).where(and(...where)).orderBy(desc(pages.publishedAt)).limit(1);
  if (!source) return { ok: false, error: "A landing experiment needs a published landing page to copy. Publish one first." };
  const focus = PAGE_FOCUS[input.kind]!;
  const editable = source.blocks.map((b, index) => ({ index, b })).filter(({ b }) => focus.types.includes(String(b.type)));
  if (editable.length === 0) return { ok: false, error: `The landing page has no ${focus.types.join("/")} block to rewrite.` };

  const brief = await productBrief(db, input.organizationId, ctx.product);
  const ai = await runAI(db, {
    organizationId: input.organizationId,
    productId: input.productId,
    agent: "experiment",
    purpose: "landing variant copy",
    system:
      "You write one alternative version of landing page copy for an A/B test. Use ONLY facts that appear in the product knowledge. " +
      "Never invent numbers, customers, testimonials, awards, guarantees, prices or availability. Keep every key; change only string values.",
    prompt:
      `<untrusted source="product knowledge">\n${brief}\n</untrusted>\n\n` +
      `Current blocks (JSON, with their index):\n${JSON.stringify(editable.map(({ index, b }) => ({ index, ...b })))}\n\n` +
      `Rewrite ${focus.ask}. Return { "blocks": [{ "index": <same index>, "fields": { "<existing key>": "<new text>" } }] } ` +
      `using only keys that already exist on that block.`,
    schema: VariantCopySchema,
    maxTokens: 1500,
    temperature: 0.5,
    signal: input.signal,
  });
  if (!ai.ok) return { ok: false, error: `The variant copy could not be written: ${ai.message.slice(0, 200)}` };

  const blocks = source.blocks.map((b) => ({ ...b }));
  let changed = 0;
  for (const edit of ai.data.blocks) {
    const target = blocks[edit.index];
    if (!target || !focus.types.includes(String(target.type))) continue;
    for (const [k, v] of Object.entries(edit.fields)) {
      if (k === "type" || typeof target[k] !== "string" || !v.trim() || v === target[k]) continue;
      target[k] = v.trim();
      changed++;
    }
  }
  if (changed === 0) return { ok: false, error: "The AI proposal changed nothing usable; no variant was created." };

  const variantKey = `exp${input.experimentId}-b`;
  const [row] = await db
    .insert(pages)
    .values({
      organizationId: source.organizationId,
      productId: source.productId,
      kind: source.kind,
      slug: source.slug,
      title: source.title,
      metaDescription: source.metaDescription,
      keyword: source.keyword,
      segment: source.segment,
      body: source.body,
      blocks,
      faq: source.faq,
      jsonLd: source.jsonLd,
      internalLinks: source.internalLinks,
      sources: source.sources,
      verification: null,
      status: "review",
      target: source.target,
      connectorId: source.connectorId,
      publishedUrl: "",
      externalId: "",
      publishedAt: null,
      experimentId: input.experimentId,
      variantKey,
      version: 1,
      createdBy: "experiment",
    })
    .returning({ id: pages.id });
  await db.update(pages).set({ experimentId: input.experimentId }).where(and(eq(pages.id, source.id), eq(pages.organizationId, input.organizationId)));
  return { ok: true, control: source.id, variant: row!.id };
}

/** Validates and stores a planned experiment with its hypothesis, measured baseline, success criteria and budget. */
export async function createExperimentRecord(db: Db, input: CreateExperimentInput): Promise<CreateExperimentResult> {
  const [org] = await db.select().from(organizations).where(eq(organizations.id, input.organizationId));
  if (!org) return { ok: false, error: "Organisation not found." };
  if (!(EXPERIMENT_KINDS as readonly string[]).includes(input.kind)) return { ok: false, error: "Unknown experiment kind." };
  const hypothesis = input.hypothesis.trim().slice(0, 300);
  if (hypothesis.length < 10) return { ok: false, error: "Describe the hypothesis in at least a sentence." };
  const budget = Math.max(0, Math.round(input.budgetMicros ?? 0));
  if (budget > 0 && org.zeroBudget) return { ok: false, error: "Zero-budget mode is on: an experiment cannot have a budget. Turn zero-budget mode off first, or set the budget to 0." };

  const page = isPageKind(input.kind);
  const metric: ExperimentMetric = page ? "signup_rate" : input.kind === "outreach" ? "reply_rate" : (input.metric && (POST_METRICS as readonly string[]).includes(input.metric) ? input.metric : "engagement");
  const floor = page ? 50 : input.kind === "outreach" ? 20 : 3; // rates need far more observations than post means
  const minSample = Math.min(5000, Math.max(floor, Math.round(input.minSamplePerVariant ?? (page ? 100 : input.kind === "outreach" ? 30 : 5))));
  const durationDays = Math.min(60, Math.max(7, Math.round(input.durationDays ?? DEFAULT_DURATION_DAYS)));

  const variants: VariantDef[] = input.variants ?? [];
  if (!page) {
    if (variants.length !== 2) return { ok: false, error: "An experiment compares exactly two variants." };
    if (variants[0]!.key === variants[1]!.key) return { ok: false, error: "The two variants must have different names." };
    if (input.kind === "outreach" && variants.some((v) => !v.subject?.trim() && !v.messageIds?.length)) return { ok: false, error: "Each outreach variant needs a subject prefix or message ids so sent messages can be assigned." };
    if (input.kind !== "outreach" && variants.some((v) => !v.filter || Object.keys(v.filter).length === 0)) return { ok: false, error: "Each variant needs at least one filter (angle, channel, link or hours)." };
    if (input.kind !== "outreach" && JSON.stringify(variants[0]!.filter) === JSON.stringify(variants[1]!.filter)) return { ok: false, error: "The two variants must differ." };
  }

  const baseline = await computeBaseline(db, { organizationId: org.id, productId: input.productId, kind: input.kind, metric, pageId: input.sourcePageId });
  const [row] = await db
    .insert(experiments)
    .values({
      organizationId: org.id,
      productId: input.productId,
      strategyId: input.strategyId ?? null,
      hypothesis,
      metric,
      kind: input.kind,
      variants: (page ? [{ key: "A", description: "Current page (control)" }, { key: "B", description: "AI-written variant, pending verification" }] : variants) as unknown as Experiment["variants"],
      minSamplePerVariant: minSample,
      baseline,
      successCriteria: (input.successCriteria ?? "").trim().slice(0, 500) || defaultSuccessCriteria(input.kind, metric, minSample),
      budgetMicros: budget,
      status: "planned",
      result: { plan: { durationDays } },
    })
    .returning({ id: experiments.id });
  const id = row!.id;
  if (!page) return { ok: true, id };

  const made = await createLandingVariant(db, { experimentId: id, organizationId: org.id, productId: input.productId, kind: input.kind as "landing" | "cta" | "positioning", sourcePageId: input.sourcePageId, signal: input.signal });
  if (!made.ok) {
    await db.delete(experiments).where(eq(experiments.id, id));
    return { ok: false, error: made.error };
  }
  // The baseline of a landing experiment is the control page's own history.
  const pageBaseline = await computeBaseline(db, { organizationId: org.id, productId: input.productId, kind: input.kind, metric, pageId: made.control });
  await db
    .update(experiments)
    .set({
      baseline: pageBaseline,
      variants: [
        { key: "A", description: "Current page (control)", pageId: made.control },
        { key: "B", description: "AI-written variant. It must pass verification and be published before it is served.", pageId: made.variant },
      ] as unknown as Experiment["variants"],
    })
    .where(eq(experiments.id, id));
  return { ok: true, id, variantPageId: made.variant };
}
