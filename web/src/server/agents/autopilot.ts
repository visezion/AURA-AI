import { and, asc, desc, eq, inArray, isNotNull, ne } from "drizzle-orm";
import type { Db } from "@/db";
import {
  campaigns,
  competitors,
  experiments,
  opportunities,
  organizations,
  pages,
  products,
  strategies,
  type Channel,
  type Organization,
  type PolicyCategory,
} from "@/db/schema";
import { audit } from "../audit";
import { authorize, type Authorization } from "../autonomy/authorize";
import { NEEDS_APPROVAL, recordDecision, recordDecisionOnce, type DecisionInput } from "../autonomy/decisions";
import { CHANNEL_KINDS, channelConnector } from "../connectors/registry";
import { enqueue } from "../jobs/queue";
import { autonomyOf, canRunExperiments } from "../policy";
import { INTEL_TASK_INFO, type IntelTask } from "../intel/tasks";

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
  assets: 7,
  content: 7,
  landing: 14,
  site_maintenance: 1,
  business_discovery: 7,
  /** Hourly. */
  inbox: 1 / 24,
  outreach: 1,
  campaign_review: 1,
};

/** Tasks that prepare content or messages; each is checked against the policy for its category before it is queued. */
const GATED_TASKS: Partial<Record<IntelTask, PolicyCategory>> = {
  assets: "asset_generation",
  content: "asset_generation",
  landing: "asset_generation",
  outreach: "outreach_email",
};

/** Level 5 replaces these person decisions; everything else stays with people at every level. */
export const AUTOPILOT_DECISIONS = [
  "Approve and activate the drafted strategy when none is active (and retire one after 30 days)",
  "Draft a strategy from the top opportunity (score 50+)",
  "Start planned experiments",
  "Confirm competitor candidates that have a website, so their pages are monitored",
  "Create a 28-day campaign from the active strategy when the product has none",
  "Publish website pages whose verification passed (when the website_publishing policy is allow)",
] as const;

/** Never automated, at any level. */
export const ALWAYS_A_PERSON = [
  "Replying in other people's communities: platform rules forbid automated promotion, so AURA answers the questions it finds in its own articles instead",
  "Directory listings and creating accounts on other sites (AURA does not do these; it publishes on connected accounts only)",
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
    const level = autonomyOf(org);
    for (const [task, days] of Object.entries(AUTOPILOT_CADENCE_DAYS) as [IntelTask, number][]) {
      if (level < INTEL_TASK_INFO[task].minAutonomy) continue;
      const gate = GATED_TASKS[task];
      let auth: Authorization | null = null;
      if (gate) {
        auth = await authorize(db, org, gate, { now });
        if (auth.decision === "deny") continue;
      }
      const bucket = Math.floor(now.getTime() / (days * DAY));
      const id = await enqueue(
        db,
        "intel.run",
        { organizationId: org.id, productId: product.id, task },
        { organizationId: org.id, idempotencyKey: `autopilot:${product.id}:${task}:${days}d:${bucket}`, timeoutSeconds: 900, maxAttempts: 2 },
      );
      if (id) {
        queued++;
        if (gate && auth) {
          await recordDecision(db, {
            organizationId: org.id,
            productId: product.id,
            actor: "autopilot",
            category: gate,
            action: `task.${task}.queued`,
            subjectType: "job",
            subjectId: id,
            rationale: `Scheduled ${INTEL_TASK_INFO[task].label.toLowerCase()} (every ${days >= 1 ? `${days} day(s)` : "hour"}). ${auth.explanation}`,
            inputs: { task, cadenceDays: days, jobId: id },
            policyDecision: auth.decision,
            outcome: "queued",
          });
        }
      }
    }
    if (level >= 5) decisions += await levelFiveDecisions(db, org, product.id, now);
  }
  return { queued, decisions };
}

const DATE = (d: Date) => d.toISOString().slice(0, 10);

type Ctx = { db: Db; org: Organization; productId: number; now: Date };

/** Records the decision and returns true when the action may go ahead (policy allow). Approval and deny are logged once. */
async function gate(
  c: Ctx,
  category: PolicyCategory,
  d: Omit<DecisionInput, "organizationId" | "productId" | "actor" | "category" | "policyDecision" | "outcome">,
): Promise<Authorization | null> {
  const auth = await authorize(c.db, c.org, category, { now: c.now });
  if (auth.decision === "allow") return auth;
  await recordDecisionOnce(c.db, {
    ...d,
    organizationId: c.org.id,
    productId: c.productId,
    actor: "autopilot",
    category,
    policyDecision: auth.decision,
    outcome: auth.decision === "approval" ? NEEDS_APPROVAL : `blocked: ${auth.reasons.join(" ")}`,
    rationale: `${d.rationale} ${auth.explanation}`,
  });
  return null;
}

async function done(c: Ctx, category: PolicyCategory, auth: Authorization, d: Omit<DecisionInput, "organizationId" | "productId" | "actor" | "category" | "policyDecision">): Promise<void> {
  await recordDecision(c.db, { ...d, organizationId: c.org.id, productId: c.productId, actor: "autopilot", category, policyDecision: auth.decision });
}

async function levelFiveDecisions(db: Db, org: Organization, productId: number, now: Date): Promise<number> {
  let n = 0;
  const c: Ctx = { db, org, productId, now };
  const scope = (t: { organizationId: typeof strategies.organizationId; productId: typeof strategies.productId }) =>
    and(eq(t.organizationId, org.id), eq(t.productId, productId));

  // Strategy: keep exactly one active strategy, refreshed monthly.
  const [active] = await db
    .select()
    .from(strategies)
    .where(and(scope(strategies), eq(strategies.status, "active")))
    .limit(1);
  if (active && active.updatedAt.getTime() < now.getTime() - 30 * DAY) {
    const auth = await gate(c, "strategy_activation", {
      action: "strategy.complete",
      subjectType: "strategy",
      subjectId: active.id,
      rationale: `Strategy "${active.title}" has been active for 30 days or more, so it is retired and a fresh one is drafted.`,
      inputs: { strategyId: active.id, updatedAt: active.updatedAt.toISOString() },
    });
    if (auth) {
      await db.update(strategies).set({ status: "completed", updatedAt: now }).where(and(eq(strategies.id, active.id), eq(strategies.organizationId, org.id)));
      await audit(db, org.id, ACTOR, "strategy.complete", `strategy:${active.id}`, { reason: "Active for 30 days; autopilot drafts a fresh one." });
      await done(c, "strategy_activation", auth, {
        action: "strategy.complete",
        subjectType: "strategy",
        subjectId: active.id,
        rationale: `Strategy "${active.title}" was active for 30 days or more, so it was marked completed and a fresh one will be drafted.`,
        inputs: { strategyId: active.id, updatedAt: active.updatedAt.toISOString() },
        outcome: "done",
      });
      n++;
    }
  } else if (!active) {
    const [candidate] = await db
      .select()
      .from(strategies)
      .where(and(scope(strategies), inArray(strategies.status, ["approved", "draft"])))
      .orderBy(asc(strategies.status), desc(strategies.createdAt)) // "approved" sorts before "draft"
      .limit(1);
    if (candidate) {
      const inputs = { strategyId: candidate.id, from: candidate.status, opportunityId: candidate.opportunityId, channels: candidate.channels.map((x) => x.channel), kpis: candidate.kpis.length };
      const auth = await gate(c, "strategy_activation", {
        action: "strategy.activate",
        subjectType: "strategy",
        subjectId: candidate.id,
        rationale: `No strategy is active; "${candidate.title}" (${candidate.status}) is the newest candidate.`,
        inputs,
      });
      if (auth) {
        await db.update(strategies).set({ status: "active", updatedAt: now }).where(and(eq(strategies.id, candidate.id), eq(strategies.organizationId, org.id)));
        await audit(db, org.id, ACTOR, "strategy.activate", `strategy:${candidate.id}`, { from: candidate.status, reason: "Autonomy level 5: no strategy was active." });
        await done(c, "strategy_activation", auth, {
          action: "strategy.activate",
          subjectType: "strategy",
          subjectId: candidate.id,
          rationale: `No strategy was active, so the newest candidate "${candidate.title}" (${candidate.status}) was activated.`,
          inputs,
          outcome: "done",
        });
        n++;
      }
    } else {
      const [top] = await db
        .select()
        .from(opportunities)
        .where(and(eq(opportunities.organizationId, org.id), eq(opportunities.productId, productId), inArray(opportunities.status, ["new", "prioritized"])))
        .orderBy(desc(opportunities.score))
        .limit(1);
      if (top && top.score >= 50) {
        const auth = await authorize(db, org, "research", { now });
        const week = Math.floor(now.getTime() / (7 * DAY));
        const id =
          auth.decision === "allow"
            ? await enqueue(
                db,
                "intel.run",
                { organizationId: org.id, productId, task: "strategy", opportunityId: top.id },
                { organizationId: org.id, idempotencyKey: `autopilot:${productId}:strategy:${top.id}:${week}`, timeoutSeconds: 900, maxAttempts: 2 },
              )
            : null;
        if (id) {
          await audit(db, org.id, ACTOR, "strategy.draft_requested", `opportunity:${top.id}`, { score: top.score });
          await done(c, "research", auth, {
            action: "strategy.draft_requested",
            subjectType: "opportunity",
            subjectId: top.id,
            rationale: `No strategy exists; the top opportunity "${top.title}" scored ${top.score} (50 or more), so a strategy draft was queued.`,
            inputs: { opportunityId: top.id, score: top.score, jobId: id },
            outcome: "queued",
          });
          n++;
        }
      }
    }
  }

  // Campaign: an active strategy with no campaign of the same name gets a 28-day campaign on usable channels.
  n += await createCampaignFromStrategy(c);

  // Experiments: start what the experiment agent planned.
  if (canRunExperiments(org)) {
    const planned = await db
      .select()
      .from(experiments)
      .where(and(eq(experiments.organizationId, org.id), eq(experiments.productId, productId), eq(experiments.status, "planned")));
    for (const exp of planned) {
      const plan = (exp.result as { plan?: { durationDays?: number } }).plan;
      const days = Math.min(60, Math.max(7, plan?.durationDays ?? 21));
      const inputs = { experimentId: exp.id, metric: exp.metric, kind: exp.kind, days, variants: exp.variants.length };
      const auth = await gate(c, "experiment_start", {
        action: "experiment.start",
        subjectType: "experiment",
        subjectId: exp.id,
        rationale: `Experiment "${exp.hypothesis.slice(0, 120)}" is planned and ready to run for ${days} days.`,
        inputs,
      });
      if (!auth) continue;
      const started = await db
        .update(experiments)
        .set({ status: "running", startAt: now, endAt: new Date(now.getTime() + days * DAY) })
        .where(and(eq(experiments.id, exp.id), eq(experiments.organizationId, org.id), eq(experiments.status, "planned")))
        .returning({ id: experiments.id });
      if (started.length) {
        await audit(db, org.id, ACTOR, "experiment.started", `experiment:${exp.id}`, { days });
        await done(c, "experiment_start", auth, {
          action: "experiment.start",
          subjectType: "experiment",
          subjectId: exp.id,
          rationale: `Started the planned experiment for ${days} days.`,
          inputs,
          outcome: "done",
        });
        n++;
      }
    }
  }

  // Competitors: confirm candidates with a website so the radar can watch their public pages.
  const candidates = await db
    .select()
    .from(competitors)
    .where(and(eq(competitors.organizationId, org.id), eq(competitors.productId, productId), eq(competitors.status, "candidate"), isNotNull(competitors.website), ne(competitors.website, "")));
  for (const comp of candidates) {
    const inputs = { competitorId: comp.id, name: comp.name, website: comp.website };
    const auth = await gate(c, "competitor_confirmation", {
      action: "competitor.confirm",
      subjectType: "competitor",
      subjectId: comp.id,
      rationale: `${comp.name} is a competitor candidate with a website, so its public pages can be monitored.`,
      inputs,
    });
    if (!auth) continue;
    await db.update(competitors).set({ status: "confirmed" }).where(and(eq(competitors.id, comp.id), eq(competitors.organizationId, org.id), eq(competitors.status, "candidate")));
    await audit(db, org.id, ACTOR, "competitor.confirmed", `competitor:${comp.id}`, { name: comp.name, website: comp.website });
    await done(c, "competitor_confirmation", auth, {
      action: "competitor.confirm",
      subjectType: "competitor",
      subjectId: comp.id,
      rationale: `Confirmed ${comp.name}: it has a website, so the radar now watches its public pages.`,
      inputs,
      outcome: "done",
    });
    n++;
  }

  n += await publishVerifiedPages(c);
  return n;
}

async function createCampaignFromStrategy(c: Ctx): Promise<number> {
  const { db, org, productId, now } = c;
  const [strategy] = await db
    .select()
    .from(strategies)
    .where(and(eq(strategies.organizationId, org.id), eq(strategies.productId, productId), eq(strategies.status, "active")))
    .limit(1);
  if (!strategy) return 0;
  const existing = await db
    .select({ id: campaigns.id })
    .from(campaigns)
    .where(and(eq(campaigns.organizationId, org.id), eq(campaigns.productId, productId), eq(campaigns.name, strategy.title.slice(0, 200))))
    .limit(1);
  if (existing.length) return 0;
  const usable: string[] = [];
  for (const ch of strategy.channels.map((x) => x.channel)) {
    if (usable.includes(ch) || !(ch in CHANNEL_KINDS) || ch === "email") continue;
    if (await channelConnector(db, org.id, ch as Channel, productId)) usable.push(ch);
  }
  const inputs = { strategyId: strategy.id, requestedChannels: strategy.channels.map((x) => x.channel), usableChannels: usable };
  if (usable.length === 0) {
    await recordDecisionOnce(db, {
      organizationId: org.id,
      productId,
      actor: "autopilot",
      category: "campaign_creation",
      action: "campaign.create",
      subjectType: "strategy",
      subjectId: strategy.id,
      rationale: `Strategy "${strategy.title}" is active but none of its channels has a working connection, so no campaign was created. Connect a channel in Connections.`,
      inputs,
      policyDecision: "n/a",
      outcome: "blocked: no usable channel",
    });
    return 0;
  }
  const auth = await gate(c, "campaign_creation", {
    action: "campaign.create",
    subjectType: "strategy",
    subjectId: strategy.id,
    rationale: `Strategy "${strategy.title}" is active and the product has no campaign for it.`,
    inputs,
  });
  if (!auth) return 0;
  const [row] = await db
    .insert(campaigns)
    .values({
      organizationId: org.id,
      productId,
      name: strategy.title.slice(0, 200),
      goal: strategy.objective,
      channels: usable,
      startDate: DATE(now),
      endDate: DATE(new Date(now.getTime() + 28 * DAY)),
      status: "active",
    })
    .returning({ id: campaigns.id });
  await audit(db, org.id, ACTOR, "campaign.create", `campaign:${row!.id}`, { strategyId: strategy.id, channels: usable });
  await done(c, "campaign_creation", auth, {
    action: "campaign.create",
    subjectType: "campaign",
    subjectId: row!.id,
    rationale: `Created a 28-day campaign from the active strategy "${strategy.title}" on ${usable.join(", ")}.`,
    inputs: { ...inputs, campaignId: row!.id },
    outcome: "done",
  });
  return 1;
}

/** Publishes pages that passed verification, only when the website_publishing policy says allow. */
async function publishVerifiedPages(c: Ctx): Promise<number> {
  const { db, org, productId } = c;
  const review = (await db.select().from(pages).where(and(eq(pages.organizationId, org.id), eq(pages.productId, productId), eq(pages.status, "review")))).filter((p) => p.verification?.passed === true);
  if (review.length === 0) return 0;
  let published = 0;
  for (const page of review) {
    const inputs = { pageId: page.id, kind: page.kind, slug: page.slug, target: page.target, verificationPassed: true, words: page.verification?.quality.words ?? null };
    const auth = await gate(c, "website_publishing", {
      action: "page.publish",
      subjectType: "page",
      subjectId: page.id,
      rationale: `Page "${page.title}" passed verification (facts, originality, quality and compliance).`,
      inputs,
    });
    if (!auth) continue;
    let result: { ok: boolean; url?: string; error?: string };
    try {
      const mod = (await import("@/server/publishing")) as { publishPage: (db: Db, organizationId: number, pageId: number, actor: string) => Promise<{ ok: boolean; url?: string; reason?: string; error?: string }> };
      const r = await mod.publishPage(db, org.id, page.id, "autopilot");
      result = r.ok ? r : { ok: false, error: r.reason ?? r.error ?? "Publishing failed" };
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : "Publishing failed" };
    }
    await done(c, "website_publishing", auth, {
      action: "page.publish",
      subjectType: "page",
      subjectId: page.id,
      rationale: result.ok ? `Published "${page.title}" after it passed verification.` : `Tried to publish "${page.title}" but it did not go out.`,
      inputs: { ...inputs, url: result.url ?? null },
      outcome: result.ok ? "done" : `failed: ${result.error ?? "unknown error"}`,
    });
    if (result.ok) published++;
  }
  return published;
}
