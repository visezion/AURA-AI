import { and, asc, desc, eq, lt, sql } from "drizzle-orm";
import { query, type Db } from "@/db";
import { CYCLE_STAGES, agentRuns, cycles, organizations, posts, products, type AgentKind, type CycleStage } from "@/db/schema";
import { audit } from "../audit";
import { enqueue } from "../jobs/queue";
import { PermanentError } from "../jobs/worker";
import { loadOrgProduct, withRun } from "./framework";
import { runContent } from "./content";
import { runMarketResearch } from "./market";
import { runIntelTask } from "../intel/run";
import { runPerformance } from "./performance";
import { runSales } from "./sales";
import { runStrategy } from "./strategy";
import { errMessage, isoDate, type AgentInput } from "./util";

const STAGE_JOB = { maxAttempts: 3, priority: 2 } as const;

function stageTimeout(stage: CycleStage): number {
  return stage === "content" || stage === "research" ? 900 : 600;
}

async function enqueueStage(db: Db, organizationId: number, cycleId: number, stage: CycleStage, keySuffix = ""): Promise<number | null> {
  return enqueue(db, "cycle.stage", { cycleId }, {
    organizationId,
    idempotencyKey: `cycle.stage:${cycleId}:${stage}${keySuffix}`,
    timeoutSeconds: stageTimeout(stage),
    ...STAGE_JOB,
  });
}

/** Recurring: starts due cycles for autonomous products and rescues cycles that lost their stage job. */
export async function orchestratorTick(db: Db): Promise<{ started: number; rescued: number }> {
  const now = new Date();
  let started = 0;
  let rescued = 0;

  const candidates = await db
    .select({ product: products })
    .from(products)
    .innerJoin(organizations, eq(organizations.id, products.organizationId))
    .where(and(eq(products.autonomous, true), eq(organizations.paused, false), eq(organizations.emergencyStop, false)));

  for (const { product } of candidates) {
    const [latest] = await db
      .select()
      .from(cycles)
      .where(and(eq(cycles.organizationId, product.organizationId), eq(cycles.productId, product.id)))
      .orderBy(desc(cycles.startedAt))
      .limit(1);
    if (latest?.status === "running") continue;
    const due = !latest || latest.startedAt.getTime() <= now.getTime() - product.cycleDays * 86_400_000;
    if (!due) continue;
    const id = await enqueue(db, "cycle.start", { organizationId: product.organizationId, productId: product.id }, {
      organizationId: product.organizationId,
      idempotencyKey: `cycle.start:${product.id}:${isoDate(now)}`,
      maxAttempts: 2,
      priority: 2,
    });
    if (id) started++;
  }

  // Stuck cycles: running for over a day while no stage job is queued or running.
  const stuck = await db
    .select({ cycle: cycles })
    .from(cycles)
    .innerJoin(organizations, eq(organizations.id, cycles.organizationId))
    .where(
      and(
        eq(cycles.status, "running"),
        lt(cycles.startedAt, new Date(now.getTime() - 24 * 3_600_000)),
        eq(organizations.paused, false),
        eq(organizations.emergencyStop, false),
      ),
    );
  for (const { cycle } of stuck) {
    const active = await query<{ n: number }>(
      db,
      sql`select count(*)::int as n from jobs where kind = 'cycle.stage' and organization_id = ${cycle.organizationId}
          and payload->>'cycleId' = ${String(cycle.id)} and status in ('queued','running')`,
    );
    if (Number(active[0]?.n ?? 0) > 0) continue;
    if (cycle.stage === "done") continue;
    const id = await enqueueStage(db, cycle.organizationId, cycle.id, cycle.stage, `:rescue:${isoDate(now)}`);
    if (id) {
      rescued++;
      await audit(db, cycle.organizationId, { type: "system", id: "orchestrator" }, "cycle.rescued", `cycle:${cycle.id}`, { stage: cycle.stage });
    }
  }
  return { started, rescued };
}

/** Job cycle.start: opens a cycle and queues its first stage. */
export async function startCycle(
  db: Db,
  input: { organizationId: number; productId: number; manual?: boolean },
): Promise<{ started: boolean; cycleId?: number; reason?: string }> {
  const ctx = await loadOrgProduct(db, input.organizationId, input.productId);
  if (!ctx) throw new PermanentError("Product not found");
  const { org } = ctx;
  if (org.emergencyStop || org.paused) return { started: false, reason: org.emergencyStop ? "Emergency stop is on." : "AURA is paused." };
  const [running] = await db
    .select({ id: cycles.id })
    .from(cycles)
    .where(and(eq(cycles.organizationId, org.id), eq(cycles.productId, input.productId), eq(cycles.status, "running")))
    .limit(1);
  if (running) return { started: false, cycleId: running.id, reason: "A cycle is already running for this product." };

  const [cycle] = await db
    .insert(cycles)
    .values({ organizationId: org.id, productId: input.productId, mode: org.mode, stage: "research", status: "running" })
    .onConflictDoNothing()
    .returning({ id: cycles.id });
  if (!cycle) return { started: false, reason: "A cycle is already running for this product." };
  await audit(db, org.id, input.manual ? { type: "user", id: "manual" } : { type: "system", id: "orchestrator" }, "cycle.started", `cycle:${cycle!.id}`, {
    productId: input.productId,
    mode: org.mode,
    manual: !!input.manual,
  });
  await enqueueStage(db, org.id, cycle!.id, "research");
  return { started: true, cycleId: cycle!.id };
}

async function cycleSummary(db: Db, organizationId: number, cycleId: number): Promise<string> {
  const runs = await db
    .select({ agent: agentRuns.agent, task: agentRuns.task, summary: agentRuns.summary, status: agentRuns.status })
    .from(agentRuns)
    .where(and(eq(agentRuns.organizationId, organizationId), eq(agentRuns.cycleId, cycleId)))
    .orderBy(asc(agentRuns.id));
  return runs.map((r) => `${r.agent} (${r.status}): ${r.summary.slice(0, 220)}`).join("\n");
}

/** Job cycle.stage: runs the cycle's current stage, then queues the next one. */
export async function runCycleStage(
  db: Db,
  input: { cycleId: number; jobId?: number | null; signal?: AbortSignal; attempts?: number; maxAttempts?: number },
): Promise<{ stage: CycleStage; status: string; skipped?: boolean }> {
  const [cycle] = await db.select().from(cycles).where(eq(cycles.id, input.cycleId));
  if (!cycle || cycle.status !== "running") return { stage: cycle?.stage ?? "done", status: cycle?.status ?? "missing", skipped: true };
  const orgId = cycle.organizationId;
  const stage = cycle.stage;
  const base: AgentInput = { organizationId: orgId, productId: cycle.productId, cycleId: cycle.id, jobId: input.jobId, signal: input.signal };

  try {
    switch (stage) {
      case "research":
        await runMarketResearch(db, base);
        await runGrowthResearch(db, base);
        break;
      case "strategy":
        await runStrategy(db, base);
        break;
      case "content":
        await runContent(db, base);
        break;
      case "publishing":
        await recordPublishing(db, base);
        break;
      case "sales":
        await runSales(db, base);
        break;
      case "performance":
        await runPerformance(db, base);
        break;
      case "done":
        break;
    }
  } catch (err) {
    const last = err instanceof PermanentError || (input.attempts != null && input.maxAttempts != null && input.attempts >= input.maxAttempts);
    if (last) {
      await db
        .update(cycles)
        .set({ status: "failed", finishedAt: new Date(), summary: `Stopped at the ${stage} stage: ${errMessage(err).slice(0, 300)}` })
        .where(and(eq(cycles.id, cycle.id), eq(cycles.organizationId, orgId), eq(cycles.status, "running")));
      await audit(db, orgId, { type: "system", id: "orchestrator" }, "cycle.failed", `cycle:${cycle.id}`, { stage, error: errMessage(err).slice(0, 300) });
    }
    throw err;
  }

  const next = CYCLE_STAGES[CYCLE_STAGES.indexOf(stage) + 1] ?? "done";
  if (next === "done" || stage === "done") {
    const summary = await cycleSummary(db, orgId, cycle.id);
    await db
      .update(cycles)
      .set({ stage: "done", status: "succeeded", finishedAt: new Date(), summary })
      .where(and(eq(cycles.id, cycle.id), eq(cycles.organizationId, orgId)));
    await audit(db, orgId, { type: "system", id: "orchestrator" }, "cycle.succeeded", `cycle:${cycle.id}`);
    return { stage: "done", status: "succeeded" };
  }
  await db.update(cycles).set({ stage: next }).where(and(eq(cycles.id, cycle.id), eq(cycles.organizationId, orgId), eq(cycles.stage, stage)));
  await enqueueStage(db, orgId, cycle.id, next);
  return { stage: next, status: "running" };
}

/**
 * Live growth research inside a cycle: public evidence → findings, competitor change checks,
 * then opportunity scoring. Each step records its own agent run; a failure here never stops
 * the cycle (the plan can still be made from what is known).
 */
async function runGrowthResearch(db: Db, base: AgentInput): Promise<void> {
  for (const task of ["market", "competitor_radar", "opportunity"] as const) {
    try {
      await runIntelTask(db, task, { organizationId: base.organizationId, productId: base.productId, cycleId: base.cycleId, jobId: base.jobId, signal: base.signal });
    } catch (err) {
      if (base.signal?.aborted) throw err;
      await audit(db, base.organizationId, { type: "system", id: "orchestrator" }, "intel.failed", `cycle:${base.cycleId}`, { task, error: errMessage(err).slice(0, 300) });
    }
  }
}

/** The publishing stage only reports: posts go out through publish.due at their scheduled times. */
async function recordPublishing(db: Db, input: AgentInput) {
  await withRun(
    db,
    { organizationId: input.organizationId, productId: input.productId, cycleId: input.cycleId, jobId: input.jobId, agent: "content", task: "Schedule publishing" },
    async () => {
      const rows = await db
        .select({ status: posts.status, channel: posts.channel, scheduledAt: posts.scheduledAt })
        .from(posts)
        .where(and(eq(posts.organizationId, input.organizationId), eq(posts.cycleId, input.cycleId!)));
      const scheduled = rows.filter((r) => r.status === "scheduled");
      const times = scheduled.map((r) => r.scheduledAt?.getTime() ?? 0).filter(Boolean);
      const channels = [...new Set(scheduled.map((r) => r.channel))];
      const range = times.length ? `${new Date(Math.min(...times)).toISOString().slice(0, 16)} to ${new Date(Math.max(...times)).toISOString().slice(0, 16)} UTC` : "n/a";
      return {
        summary:
          `${scheduled.length} post(s) are scheduled on ${channels.join(", ") || "no channel"} (${range}). ` +
          `Each is checked by policy at its time: depending on the mode it is published, simulated, sent for approval or left for manual posting. Nothing is published by this step.`,
        output: { scheduled: scheduled.length, total: rows.length },
      };
    },
  );
}

/** Job agent.run: one agent on demand, outside a cycle. */
export async function runSingleAgent(
  db: Db,
  input: { organizationId: number; productId: number; agent: AgentKind; jobId?: number | null; signal?: AbortSignal },
): Promise<unknown> {
  const base: AgentInput = { organizationId: input.organizationId, productId: input.productId, cycleId: null, jobId: input.jobId, signal: input.signal };
  switch (input.agent) {
    case "market":
      return runMarketResearch(db, base);
    case "strategy":
      return runStrategy(db, base);
    case "content":
      return runContent(db, base);
    case "sales":
      return runSales(db, base);
    case "performance":
      return runPerformance(db, base);
    case "orchestrator":
      return startCycle(db, { organizationId: input.organizationId, productId: input.productId, manual: true });
  }
}
