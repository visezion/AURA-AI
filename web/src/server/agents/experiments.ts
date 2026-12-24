import { and, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db";
import { CHANNELS, conversions, experiments, posts, strategies, trackedLinks, type Experiment, type Post } from "@/db/schema";
import { runAI } from "../ai/gateway";
import { growthContext } from "../intel/context";
import type { IntelInput, IntelResult } from "../intel/tasks";
import { PermanentError } from "../jobs/worker";
import { autonomyOf, canRunExperiments } from "../policy";
import { compareVariants, type VariantComparison } from "../stats";
import { addKnowledge, loadOrgProduct, productBrief, withRun } from "./framework";
import { boundedText, type AgentInput } from "./util";

export const EXPERIMENT_METRICS = ["engagement", "clicks", "conversions"] as const;
export type ExperimentMetric = (typeof EXPERIMENT_METRICS)[number];

export type VariantFilter = { angle?: string; channel?: string; hasLink?: boolean; hourFrom?: number; hourTo?: number };
export type VariantDef = { key: string; description: string; postIds?: number[]; filter?: VariantFilter };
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

function decisionText(exp: Experiment, v: VariantDef[], c: VariantComparison, final: boolean): string {
  const [a, b] = [v[0]!, v[1]!];
  if (c.status === "significant") {
    const better = c.meanA >= c.meanB ? a : b;
    return `${final ? "Concluded" : "Interim"}: "${better.key}" had the higher average ${exp.metric} (${c.meanA.toFixed(2)} for "${a.key}" vs ${c.meanB.toFixed(2)} for "${b.key}", p=${c.pValue?.toFixed(4)}, n=${c.nA}/${c.nB}). This holds for this test only; it is not a guarantee for future posts.`;
  }
  if (c.status === "insufficient_data") return `${final ? "Inconclusive" : "Interim"}: not enough measured posts (${c.nA}/${c.nB}, ${exp.minSamplePerVariant} needed per variant). No decision can be drawn.`;
  return `${final ? "Inconclusive" : "Interim"}: no significant difference in ${exp.metric} (${c.meanA.toFixed(2)} vs ${c.meanB.toFixed(2)}, p=${c.pValue?.toFixed(4)}, n=${c.nA}/${c.nB}). Treat the variants as equivalent for now.`;
}

export type ReviewOutcome = { id: number; status: Experiment["status"]; comparison: VariantComparison };

/** Re-measures one running experiment; concludes it when its end date has passed. */
export async function reviewExperiment(db: Db, exp: Experiment, runId: number | null, now = new Date()): Promise<ReviewOutcome | null> {
  const { variants, samples, ambiguous } = await assignAndMeasure(db, exp);
  if (variants.length < 2) return null;
  const comparison = compareVariants({ a: samples[0]!, b: samples[1]!, minSample: exp.minSamplePerVariant });
  const over = !!exp.endAt && exp.endAt <= now;
  const status: Experiment["status"] = !over ? "running" : comparison.status === "significant" ? "concluded" : "inconclusive";
  const result = {
    ...(exp.result as Record<string, unknown>),
    status: comparison.status,
    meanA: comparison.meanA,
    meanB: comparison.meanB,
    nA: comparison.nA,
    nB: comparison.nB,
    pValue: comparison.pValue ?? null,
    liftPct: comparison.liftPct ?? null,
    explanation: comparison.explanation,
    ambiguousPosts: ambiguous,
    final: over,
    reviewedAt: now.toISOString(),
  };
  await db
    .update(experiments)
    .set({ variants: variants as unknown as Experiment["variants"], result, status, decision: decisionText(exp, variants, comparison, over) })
    .where(and(eq(experiments.id, exp.id), eq(experiments.organizationId, exp.organizationId)));
  if (status === "concluded") {
    const better = comparison.meanA >= comparison.meanB ? variants[0]! : variants[1]!;
    await addKnowledge(db, {
      organizationId: exp.organizationId,
      productId: exp.productId,
      kind: "lesson",
      title: `Experiment: ${exp.hypothesis}`.slice(0, 300),
      content:
        `"${better.key}" (${better.description}) beat the other variant on ${exp.metric}: ` +
        `${variants[0]!.key} averaged ${comparison.meanA.toFixed(2)} (n=${comparison.nA}), ${variants[1]!.key} ${comparison.meanB.toFixed(2)} (n=${comparison.nB}); ` +
        `Welch t-test p=${comparison.pValue?.toFixed(4)}. Measured on this product's own posts only.`,
      status: "verified",
      confidence: 70,
      createdBy: "experiment",
      agentRunId: runId,
    });
  }
  return { id: exp.id, status, comparison };
}

const FilterSchema = z.object({
  angle: z.string().min(1).max(40).optional(),
  channel: z.enum(CHANNELS).optional(),
  hasLink: z.boolean().optional(),
});
export const ExperimentProposalSchema = z.object({
  hypothesis: boundedText(300),
  metric: z.enum(EXPERIMENT_METRICS),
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
            `Propose ONE experiment: a hypothesis, a metric (one of ${EXPERIMENT_METRICS.join(", ")}), exactly two variants with a filter each ` +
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
