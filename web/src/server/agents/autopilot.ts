import { and, asc, desc, eq, inArray, isNotNull, ne } from "drizzle-orm";
import type { Db } from "@/db";
import { competitors, experiments, opportunities, organizations, products, strategies, type Organization } from "@/db/schema";
import { audit } from "../audit";
import { enqueue } from "../jobs/queue";
import { autonomyOf, canRunExperiments } from "../policy";
import type { IntelTask } from "../intel/tasks";

/**
 * How often each research task runs on its own for autonomous products. Market research,
 * competitor change checks and opportunity scoring also run inside every marketing cycle.
 */
export const AUTOPILOT_CADENCE_DAYS: Partial<Record<IntelTask, number>> = {
  competitor_radar: 1,
  experiments: 1,
  community: 3,
  customer: 7,
  product_intel: 7,
  competitor_discovery: 14,
  seo: 14,
  directories: 30,
};

/** Level 5 replaces these person decisions; everything else stays with people at every level. */
export const AUTOPILOT_DECISIONS = [
  "Approve and activate the drafted strategy when none is active (and retire one after 30 days)",
  "Draft a strategy from the top opportunity (score 50+)",
  "Start planned experiments",
  "Confirm competitor candidates that have a website, so their pages are monitored",
] as const;

/** Never automated, at any level. */
export const ALWAYS_A_PERSON = [
  "Posting replies in communities (platform rules forbid automated promotion)",
  "Submitting directory listings and creating accounts",
  "Connecting accounts (OAuth sign-ins) and entering credentials",
  "Anything that costs money: purchases, paid promotion, paid channels in zero-budget mode",
  "Changing the autonomy level, zero-budget mode or emergency stop",
] as const;

const ACTOR = { type: "system" as const, id: "autopilot" };
const DAY = 86_400_000;

/**
 * Recurring job "growth.autopilot" (hourly). For every autonomous product of a running organisation:
 * queues research tasks on their cadence (any autonomy level — research only reads public data), and at
 * level 5 makes the routine decisions listed in AUTOPILOT_DECISIONS. Each decision is audited.
 */
export async function growthAutopilot(db: Db, now = new Date()): Promise<{ queued: number; decisions: number }> {
  let queued = 0;
  let decisions = 0;
  const rows = await db
    .select({ product: products, org: organizations })
    .from(products)
    .innerJoin(organizations, eq(organizations.id, products.organizationId))
    .where(and(eq(products.autonomous, true), eq(organizations.paused, false), eq(organizations.emergencyStop, false)));

  for (const { product, org } of rows) {
    for (const [task, days] of Object.entries(AUTOPILOT_CADENCE_DAYS) as [IntelTask, number][]) {
      const bucket = Math.floor(now.getTime() / (days * DAY));
      const id = await enqueue(
        db,
        "intel.run",
        { organizationId: org.id, productId: product.id, task },
        { organizationId: org.id, idempotencyKey: `autopilot:${product.id}:${task}:${days}d:${bucket}`, timeoutSeconds: 900, maxAttempts: 2 },
      );
      if (id) queued++;
    }
    if (autonomyOf(org) >= 5) decisions += await levelFiveDecisions(db, org, product.id, now);
  }
  return { queued, decisions };
}

async function levelFiveDecisions(db: Db, org: Organization, productId: number, now: Date): Promise<number> {
  let n = 0;
  const scope = (t: { organizationId: typeof strategies.organizationId; productId: typeof strategies.productId }) =>
    and(eq(t.organizationId, org.id), eq(t.productId, productId));

  // Strategy: keep exactly one active strategy, refreshed monthly.
  const [active] = await db
    .select()
    .from(strategies)
    .where(and(scope(strategies), eq(strategies.status, "active")))
    .limit(1);
  if (active && active.updatedAt.getTime() < now.getTime() - 30 * DAY) {
    await db.update(strategies).set({ status: "completed", updatedAt: now }).where(and(eq(strategies.id, active.id), eq(strategies.organizationId, org.id)));
    await audit(db, org.id, ACTOR, "strategy.complete", `strategy:${active.id}`, { reason: "Active for 30 days; autopilot drafts a fresh one." });
    n++;
  } else if (!active) {
    const [candidate] = await db
      .select()
      .from(strategies)
      .where(and(scope(strategies), inArray(strategies.status, ["approved", "draft"])))
      .orderBy(asc(strategies.status), desc(strategies.createdAt)) // "approved" sorts before "draft"
      .limit(1);
    if (candidate) {
      await db.update(strategies).set({ status: "active", updatedAt: now }).where(and(eq(strategies.id, candidate.id), eq(strategies.organizationId, org.id)));
      await audit(db, org.id, ACTOR, "strategy.activate", `strategy:${candidate.id}`, { from: candidate.status, reason: "Autonomy level 5: no strategy was active." });
      n++;
    } else {
      const [top] = await db
        .select()
        .from(opportunities)
        .where(and(eq(opportunities.organizationId, org.id), eq(opportunities.productId, productId), inArray(opportunities.status, ["new", "prioritized"])))
        .orderBy(desc(opportunities.score))
        .limit(1);
      if (top && top.score >= 50) {
        const week = Math.floor(now.getTime() / (7 * DAY));
        const id = await enqueue(
          db,
          "intel.run",
          { organizationId: org.id, productId, task: "strategy", opportunityId: top.id },
          { organizationId: org.id, idempotencyKey: `autopilot:${productId}:strategy:${top.id}:${week}`, timeoutSeconds: 900, maxAttempts: 2 },
        );
        if (id) {
          await audit(db, org.id, ACTOR, "strategy.draft_requested", `opportunity:${top.id}`, { score: top.score });
          n++;
        }
      }
    }
  }

  // Experiments: start what the experiment agent planned.
  if (canRunExperiments(org)) {
    const planned = await db
      .select()
      .from(experiments)
      .where(and(eq(experiments.organizationId, org.id), eq(experiments.productId, productId), eq(experiments.status, "planned")));
    for (const exp of planned) {
      const plan = (exp.result as { plan?: { durationDays?: number } }).plan;
      const days = Math.min(60, Math.max(7, plan?.durationDays ?? 21));
      const started = await db
        .update(experiments)
        .set({ status: "running", startAt: now, endAt: new Date(now.getTime() + days * DAY) })
        .where(and(eq(experiments.id, exp.id), eq(experiments.organizationId, org.id), eq(experiments.status, "planned")))
        .returning({ id: experiments.id });
      if (started.length) {
        await audit(db, org.id, ACTOR, "experiment.started", `experiment:${exp.id}`, { days });
        n++;
      }
    }
  }

  // Competitors: confirm candidates with a website so the radar can watch their public pages.
  const candidates = await db
    .select()
    .from(competitors)
    .where(and(eq(competitors.organizationId, org.id), eq(competitors.productId, productId), eq(competitors.status, "candidate"), isNotNull(competitors.website), ne(competitors.website, "")));
  for (const c of candidates) {
    await db.update(competitors).set({ status: "confirmed" }).where(and(eq(competitors.id, c.id), eq(competitors.organizationId, org.id), eq(competitors.status, "candidate")));
    await audit(db, org.id, ACTOR, "competitor.confirmed", `competitor:${c.id}`, { name: c.name, website: c.website });
    n++;
  }
  return n;
}
