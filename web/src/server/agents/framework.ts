import { and, desc, eq, gt, isNull, or, sql } from "drizzle-orm";
import { query, type Db } from "@/db";
import {
  actions,
  agentRuns,
  KNOWLEDGE_KINDS,
  knowledge,
  organizations,
  products,
  type AgentKind,
  type KnowledgeKind,
  type KnowledgeStatus,
  type Organization,
  type Product,
} from "@/db/schema";
import { enqueue } from "../jobs/queue";
import type { PolicyResult } from "../policy";
import { audit } from "../audit";

export type RunHandle = { id: number; organizationId: number; productId: number | null; agent: AgentKind; cycleId: number | null };

export async function startRun(
  db: Db,
  input: { organizationId: number; productId?: number | null; cycleId?: number | null; jobId?: number | null; agent: AgentKind; task: string },
): Promise<RunHandle> {
  if (input.jobId) {
    // A retried job: the earlier attempt's run was cut off (worker restart, lease expiry) and would stay "running".
    await db
      .update(agentRuns)
      .set({ status: "failed", summary: "Interrupted: the job was retried.", error: "Interrupted: the worker stopped before this run finished; the job was retried.", finishedAt: new Date() })
      .where(and(eq(agentRuns.jobId, input.jobId), eq(agentRuns.agent, input.agent), eq(agentRuns.task, input.task), eq(agentRuns.status, "running")));
  }
  const [row] = await db
    .insert(agentRuns)
    .values({
      organizationId: input.organizationId,
      productId: input.productId ?? null,
      cycleId: input.cycleId ?? null,
      jobId: input.jobId ?? null,
      agent: input.agent,
      task: input.task,
    })
    .returning({ id: agentRuns.id });
  return { id: row.id, organizationId: input.organizationId, productId: input.productId ?? null, agent: input.agent, cycleId: input.cycleId ?? null };
}

export async function finishRun(
  db: Db,
  run: RunHandle,
  result: { status: "succeeded" | "failed" | "blocked"; summary: string; output?: unknown; error?: string; usedAi?: boolean; costMicros?: number },
): Promise<void> {
  await db
    .update(agentRuns)
    .set({
      status: result.status,
      summary: result.summary.slice(0, 4000),
      output: (result.output ?? null) as never,
      error: result.error?.slice(0, 2000) ?? null,
      usedAi: result.usedAi ?? false,
      costMicros: result.costMicros ?? 0,
      finishedAt: new Date(),
    })
    .where(eq(agentRuns.id, run.id));
  await audit(db, run.organizationId, { type: "agent", id: run.agent }, `agent.${result.status}`, `run:${run.id}`, {
    summary: result.summary.slice(0, 300),
  });
}

/** Runs `fn` inside an agent-run record; failures are recorded and re-thrown for the job's retry policy. */
export async function withRun<T>(
  db: Db,
  input: Parameters<typeof startRun>[1],
  fn: (run: RunHandle) => Promise<{ summary: string; output?: unknown; usedAi?: boolean; costMicros?: number; status?: "succeeded" | "blocked"; value?: T }>,
): Promise<T | undefined> {
  const run = await startRun(db, input);
  try {
    const r = await fn(run);
    await finishRun(db, run, { status: r.status ?? "succeeded", summary: r.summary, output: r.output, usedAi: r.usedAi, costMicros: r.costMicros });
    return r.value;
  } catch (err) {
    await finishRun(db, run, { status: "failed", summary: `Failed: ${(err as Error).message}`, error: (err as Error).stack ?? String(err) });
    throw err;
  }
}

export async function loadOrgProduct(db: Db, organizationId: number, productId: number): Promise<{ org: Organization; product: Product } | null> {
  const [row] = await db
    .select({ org: organizations, product: products })
    .from(products)
    .innerJoin(organizations, eq(organizations.id, products.organizationId))
    .where(and(eq(products.id, productId), eq(products.organizationId, organizationId)));
  return row ?? null;
}

/* ---------------------------- knowledge ---------------------------- */

export async function addKnowledge(
  db: Db,
  item: {
    organizationId: number;
    productId?: number | null;
    kind: KnowledgeKind;
    title: string;
    content?: string;
    status: KnowledgeStatus;
    sourceUrl?: string;
    confidence?: number;
    createdBy: string;
    agentRunId?: number | null;
    expiresInDays?: number;
  },
): Promise<number | null> {
  // Avoid storing the same title twice for the same product and kind.
  const existing = await db
    .select({ id: knowledge.id })
    .from(knowledge)
    .where(
      and(
        eq(knowledge.organizationId, item.organizationId),
        item.productId ? eq(knowledge.productId, item.productId) : isNull(knowledge.productId),
        eq(knowledge.kind, item.kind),
        sql`lower(${knowledge.title}) = lower(${item.title})`,
      ),
    )
    .limit(1);
  if (existing.length) return null;
  const [row] = await db
    .insert(knowledge)
    .values({
      organizationId: item.organizationId,
      productId: item.productId ?? null,
      kind: item.kind,
      title: item.title.slice(0, 300),
      content: (item.content ?? "").slice(0, 8000),
      status: item.status,
      sourceUrl: item.sourceUrl ?? "",
      confidence: Math.max(0, Math.min(100, Math.round(item.confidence ?? 50))),
      createdBy: item.createdBy,
      agentRunId: item.agentRunId ?? null,
      expiresAt: item.expiresInDays ? new Date(Date.now() + item.expiresInDays * 86_400_000) : null,
    })
    .returning({ id: knowledge.id });
  return row.id;
}

/** Relevant, unexpired knowledge for a product (full-text ranked when `text` is given). */
export async function findKnowledge(
  db: Db,
  input: { organizationId: number; productId: number; kinds?: KnowledgeKind[]; statuses?: KnowledgeStatus[]; createdBy?: string; text?: string; limit?: number },
) {
  const conditions = [
    eq(knowledge.organizationId, input.organizationId),
    or(eq(knowledge.productId, input.productId), isNull(knowledge.productId)),
    or(isNull(knowledge.expiresAt), gt(knowledge.expiresAt, new Date())),
  ];
  if (input.createdBy) conditions.push(eq(knowledge.createdBy, input.createdBy));
  if (input.kinds?.length) conditions.push(sql`${knowledge.kind} in (${sql.join(input.kinds.map((k) => sql`${k}`), sql`, `)})`);
  if (input.statuses?.length)
    conditions.push(sql`${knowledge.status} in (${sql.join(input.statuses.map((k) => sql`${k}`), sql`, `)})`);
  const order = input.text
    ? [
        desc(sql`ts_rank(to_tsvector('english', ${knowledge.title} || ' ' || ${knowledge.content}), plainto_tsquery('english', ${input.text}))`),
        desc(knowledge.confidence),
        desc(knowledge.createdAt),
      ]
    : [desc(knowledge.confidence), desc(knowledge.createdAt)];
  return db
    .select()
    .from(knowledge)
    .where(and(...conditions))
    .orderBy(...order)
    .limit(input.limit ?? 30);
}

/** Compact text block of a product's facts for prompts. Verified facts are labelled as such. */
export async function productBrief(db: Db, organizationId: number, product: Product): Promise<string> {
  // What the owner added by hand ("Add what you know") always comes first and is never crowded out.
  const ownerItems = (
    await findKnowledge(db, { organizationId, productId: product.id, kinds: KNOWLEDGE_KINDS.filter((k) => k !== "source"), createdBy: "user", limit: 25 })
  );
  const seen = new Set(ownerItems.map((k) => k.id));
  const agentItems = (
    await findKnowledge(db, {
      organizationId,
      productId: product.id,
      kinds: ["fact", "audience", "positioning", "brand", "lesson", "problem"],
      limit: 40,
    })
  ).filter((k) => !seen.has(k.id));
  const items = [...ownerItems, ...agentItems].slice(0, 50);
  const lines = [
    `Product: ${product.name}`,
    product.tagline && `Tagline: ${product.tagline}`,
    product.description && `Description: ${product.description}`,
    product.audience && `Audience: ${product.audience}`,
    product.url && `Link: ${product.url}`,
    `Tone: ${product.tone}`,
    "",
    "Knowledge (status in brackets; only [verified] items may be stated as facts in public content):",
    ...items.map((k) => `- [${k.status}] (${k.kind}) ${k.title}${k.content && k.content !== k.title ? ` — ${k.content.slice(0, k.createdBy === "user" ? 600 : 300)}` : ""}`),
  ];
  return lines.filter((l): l is string => typeof l === "string" && l !== "").join("\n");
}

/** Text of verified facts, used to check whether numbers in a draft are backed by evidence. */
export async function verifiedFactText(db: Db, organizationId: number, product: Product): Promise<string> {
  const items = await findKnowledge(db, { organizationId, productId: product.id, statuses: ["verified"], limit: 200 });
  return [product.description, product.tagline, ...items.map((k) => `${k.title} ${k.content}`)].join("\n").toLowerCase();
}

/* ----------------------------- actions ----------------------------- */

const STATUS_FOR: Record<PolicyResult["decision"], "approved" | "needs_approval" | "blocked" | "simulated" | "manual"> = {
  allow: "approved",
  needs_approval: "needs_approval",
  deny: "blocked",
  simulate: "approved",
  manual: "manual",
};

/**
 * Records an agent's proposed external action with its policy decision. Allowed (and safe-test
 * simulated) actions are queued for the executor; others wait for a person or are blocked.
 * The idempotency key makes proposing the same action twice harmless.
 */
export async function proposeAction(
  db: Db,
  input: {
    organizationId: number;
    productId?: number | null;
    agentRunId?: number | null;
    type: string;
    title: string;
    payload: Record<string, unknown>;
    policy: PolicyResult;
    idempotencyKey: string;
    runAt?: Date;
  },
): Promise<{ id: number; status: string; created: boolean }> {
  const status = STATUS_FOR[input.policy.decision];
  const inserted = await db
    .insert(actions)
    .values({
      organizationId: input.organizationId,
      productId: input.productId ?? null,
      agentRunId: input.agentRunId ?? null,
      type: input.type,
      title: input.title.slice(0, 300),
      payload: { ...input.payload, simulate: input.policy.decision === "simulate" },
      status,
      decision: input.policy.decision,
      reasons: input.policy.reasons,
      idempotencyKey: input.idempotencyKey,
    })
    .onConflictDoNothing({ target: actions.idempotencyKey })
    .returning({ id: actions.id, status: actions.status });
  if (!inserted.length) {
    const [existing] = await db.select({ id: actions.id, status: actions.status }).from(actions).where(eq(actions.idempotencyKey, input.idempotencyKey));
    return { ...existing, created: false };
  }
  const row = inserted[0];
  if (status === "approved") {
    await enqueue(db, "action.execute", { actionId: row.id }, {
      organizationId: input.organizationId,
      idempotencyKey: `action.execute:${row.id}`,
      runAt: input.runAt,
      maxAttempts: 4,
      priority: 4,
    });
  }
  return { ...row, created: true };
}

/** A person approves or rejects an action waiting for approval. */
export async function decideAction(
  db: Db,
  input: { organizationId: number; actionId: number; userId: number; approve: boolean; runAt?: Date },
): Promise<boolean> {
  const rows = await db
    .update(actions)
    .set({ status: input.approve ? "approved" : "rejected", decidedBy: input.userId, decidedAt: new Date() })
    .where(and(eq(actions.id, input.actionId), eq(actions.organizationId, input.organizationId), eq(actions.status, "needs_approval")))
    .returning({ id: actions.id });
  if (!rows.length) return false;
  await audit(db, input.organizationId, { type: "user", id: String(input.userId) }, input.approve ? "action.approved" : "action.rejected", `action:${input.actionId}`);
  if (input.approve) {
    await enqueue(db, "action.execute", { actionId: input.actionId }, {
      organizationId: input.organizationId,
      idempotencyKey: `action.execute:${input.actionId}`,
      runAt: input.runAt,
      maxAttempts: 4,
      priority: 4,
    });
  }
  return true;
}

export async function countRecent(db: Db, statement: ReturnType<typeof sql>): Promise<number> {
  const rows = await query<{ n: number }>(db, statement);
  return Number(rows[0]?.n ?? 0);
}
