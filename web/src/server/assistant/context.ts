import { and, desc, eq, gte, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "@/db";
import {
  AGENTS,
  agentRuns,
  aiUsage,
  auditLog,
  businesses,
  campaigns,
  connectors,
  decisions,
  findings,
  jobs,
  knowledge,
  opportunities,
  organizations,
  outreachMessages,
  posts,
  products,
  strategies,
  workerHeartbeats,
  type AgentKind,
} from "@/db/schema";
import { aiSpend } from "../ai/gateway";
import { untrustedBlock } from "../ai/untrusted";
import { computeReadiness } from "../acquisition/readiness";
import { NEEDS_APPROVAL } from "../autonomy/decisions";
import { audienceLines, audienceSummary } from "../social/audience";

export type AssistantScope = {
  /** null = all agents */
  agent: AgentKind | null;
  /** null = all products */
  productId: number | null;
  /** Look-back window in days (1 = last 24 hours). */
  days: number;
};

export const WINDOW_OPTIONS = [1, 7, 30] as const;

export type CountMap = Record<string, number>;

/** Everything the assistant may talk about. `trusted` is system-generated; `untrusted` came from outside or from agents that read outside content. */
export type AssistantFacts = {
  scope: AssistantScope & { productName: string | null; since: string; now: string };
  trusted: {
    org: { name: string; mode: string; paused: boolean; emergencyStop: boolean; autonomyLevel: number };
    budget: { dailyMicros: number; monthlyMicros: number; spentTodayMicros: number; spentMonthMicros: number };
    runs: { byStatus: CountMap; byAgent: CountMap };
    jobs: { queued: number; running: number; failedInWindow: number; deadInWindow: number; oldestQueuedAt: string | null };
    workers: { lastSeenAt: string | null; alive: boolean };
    posts: { byStatus: CountMap; publishedInWindow: number; failedInWindow: number; scheduledUpcoming: number };
    campaigns: CountMap;
    strategies: CountMap;
    findingsNewInWindow: number;
    opportunities: CountMap;
    businesses: CountMap;
    outreach: { byStatus: CountMap; sentInWindow: number; ready: boolean | null; blockers: string[] };
    ai: { callsInWindow: number; blockedInWindow: number; errorsInWindow: number };
    connectors: { kind: string; status: string }[];
    decisionsWaiting: number;
    /** Followers per connected social account, with the change over the window when measurable. */
    audience: string[];
  };
  /** Each entry becomes one <untrusted> block in the prompt. Lines are plain text. */
  untrusted: { source: string; lines: string[] }[];
};

const clip = (s: string | null | undefined, n: number) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const toMap = (rows: { k: string | null; n: number }[]): CountMap => Object.fromEntries(rows.map((r) => [r.k ?? "unknown", Number(r.n)]));

/**
 * Collects a compact, factual snapshot of one organization. EVERY query filters by organizationId, so the
 * result can never contain another tenant's rows. Read-only.
 */
export async function buildAssistantFacts(db: Db, organizationId: number, scope: AssistantScope, now = new Date()): Promise<AssistantFacts> {
  const o = organizationId;
  const since = new Date(now.getTime() - scope.days * 86_400_000);
  const pid = scope.productId;
  const agent = scope.agent;

  const [org] = await db.select().from(organizations).where(eq(organizations.id, o));
  if (!org) throw new Error("Organization not found");
  let productName: string | null = null;
  if (pid != null) {
    const [p] = await db.select({ name: products.name }).from(products).where(and(eq(products.id, pid), eq(products.organizationId, o)));
    productName = p?.name ?? null;
  }

  const runWhere = and(eq(agentRuns.organizationId, o), gte(agentRuns.startedAt, since), pid != null ? eq(agentRuns.productId, pid) : undefined, agent ? eq(agentRuns.agent, agent) : undefined);
  const postBase = (extra?: SQL) => and(eq(posts.organizationId, o), pid != null ? eq(posts.productId, pid) : undefined, extra);
  const decWhere = and(eq(decisions.organizationId, o), gte(decisions.createdAt, since), pid != null ? eq(decisions.productId, pid) : undefined, agent ? sql`${decisions.actor} ilike ${`%${agent}%`}` : undefined);
  const usageWhere = and(eq(aiUsage.organizationId, o), gte(aiUsage.createdAt, since), pid != null ? eq(aiUsage.productId, pid) : undefined, agent ? eq(aiUsage.agent, agent) : undefined);
  const findWhere = and(eq(findings.organizationId, o), gte(findings.createdAt, since), pid != null ? eq(findings.productId, pid) : undefined, agent ? eq(findings.agent, agent) : undefined);
  const bizWhere = and(eq(businesses.organizationId, o), pid != null ? eq(businesses.productId, pid) : undefined);
  const outWhere = and(eq(outreachMessages.organizationId, o), pid != null ? eq(outreachMessages.productId, pid) : undefined);
  const jobScope = and(eq(jobs.organizationId, o), pid != null ? sql`(${jobs.payload}->>'productId')::int = ${pid}` : undefined);

  const [
    runStatus,
    runAgent,
    runList,
    jobCounts,
    [oldestQueued],
    jobFails,
    postStatus,
    postsPublished,
    postsFailed,
    postsUpcoming,
    campaignStatus,
    campaignList,
    strategyStatus,
    strategyList,
    findingList,
    oppStatus,
    oppList,
    bizStatus,
    bizList,
    outStatus,
    outRecent,
    usageStatus,
    usageBlocked,
    connectorRows,
    decList,
    [waiting],
    auditRows,
    [heartbeat],
    spend,
  ] = await Promise.all([
    db.select({ k: agentRuns.status, n: sql<number>`count(*)::int` }).from(agentRuns).where(runWhere).groupBy(agentRuns.status),
    db.select({ k: agentRuns.agent, n: sql<number>`count(*)::int` }).from(agentRuns).where(runWhere).groupBy(agentRuns.agent),
    db.select().from(agentRuns).where(runWhere).orderBy(desc(agentRuns.startedAt)).limit(15),
    db
      .select({ k: jobs.status, n: sql<number>`count(*)::int` })
      .from(jobs)
      .where(and(jobScope, sql`(${jobs.status} in ('queued','running') or ${jobs.updatedAt} >= ${since})`))
      .groupBy(jobs.status),
    db.select({ at: sql<Date | null>`min(${jobs.runAt})` }).from(jobs).where(and(jobScope, eq(jobs.status, "queued"))),
    db
      .select({ kind: jobs.kind, status: jobs.status, err: jobs.lastError, at: jobs.updatedAt })
      .from(jobs)
      .where(and(jobScope, inArray(jobs.status, ["failed", "dead"]), gte(jobs.updatedAt, since)))
      .orderBy(desc(jobs.updatedAt))
      .limit(8),
    db.select({ k: posts.status, n: sql<number>`count(*)::int` }).from(posts).where(postBase()).groupBy(posts.status),
    db.select().from(posts).where(postBase(and(eq(posts.status, "published"), gte(posts.publishedAt, since)))).orderBy(desc(posts.publishedAt)).limit(10),
    db.select().from(posts).where(postBase(and(eq(posts.status, "failed"), gte(posts.createdAt, since)))).orderBy(desc(posts.createdAt)).limit(10),
    db.select().from(posts).where(postBase(and(eq(posts.status, "scheduled"), gte(posts.scheduledAt, now)))).orderBy(posts.scheduledAt).limit(8),
    db.select({ k: campaigns.status, n: sql<number>`count(*)::int` }).from(campaigns).where(and(eq(campaigns.organizationId, o), pid != null ? eq(campaigns.productId, pid) : undefined)).groupBy(campaigns.status),
    db.select({ name: campaigns.name, status: campaigns.status, goal: campaigns.goal }).from(campaigns).where(and(eq(campaigns.organizationId, o), pid != null ? eq(campaigns.productId, pid) : undefined, inArray(campaigns.status, ["active", "paused"]))).orderBy(desc(campaigns.id)).limit(8),
    db.select({ k: strategies.status, n: sql<number>`count(*)::int` }).from(strategies).where(and(eq(strategies.organizationId, o), pid != null ? eq(strategies.productId, pid) : undefined)).groupBy(strategies.status),
    db.select({ title: strategies.title, status: strategies.status, objective: strategies.objective }).from(strategies).where(and(eq(strategies.organizationId, o), pid != null ? eq(strategies.productId, pid) : undefined)).orderBy(desc(strategies.updatedAt)).limit(5),
    db.select().from(findings).where(findWhere).orderBy(desc(findings.createdAt)).limit(8),
    db.select({ k: opportunities.status, n: sql<number>`count(*)::int` }).from(opportunities).where(and(eq(opportunities.organizationId, o), pid != null ? eq(opportunities.productId, pid) : undefined)).groupBy(opportunities.status),
    db.select({ title: opportunities.title, score: opportunities.score, status: opportunities.status }).from(opportunities).where(and(eq(opportunities.organizationId, o), pid != null ? eq(opportunities.productId, pid) : undefined, inArray(opportunities.status, ["new", "prioritized", "planned"]))).orderBy(desc(opportunities.score)).limit(5),
    db.select({ k: businesses.status, n: sql<number>`count(*)::int` }).from(businesses).where(bizWhere).groupBy(businesses.status),
    db.select({ name: businesses.name, status: businesses.status, score: businesses.score, country: businesses.country }).from(businesses).where(and(bizWhere, gte(businesses.updatedAt, since))).orderBy(desc(businesses.updatedAt)).limit(8),
    db.select({ k: outreachMessages.status, n: sql<number>`count(*)::int` }).from(outreachMessages).where(outWhere).groupBy(outreachMessages.status),
    db
      .select({ subject: outreachMessages.subject, status: outreachMessages.status, step: outreachMessages.step, sentAt: outreachMessages.sentAt, error: outreachMessages.error, createdAt: outreachMessages.createdAt })
      .from(outreachMessages)
      .where(and(outWhere, gte(outreachMessages.createdAt, since)))
      .orderBy(desc(outreachMessages.createdAt))
      .limit(8),
    db.select({ k: aiUsage.status, n: sql<number>`count(*)::int` }).from(aiUsage).where(usageWhere).groupBy(aiUsage.status),
    db.select({ agent: aiUsage.agent, purpose: aiUsage.purpose, error: aiUsage.error }).from(aiUsage).where(and(usageWhere, inArray(aiUsage.status, ["blocked", "error"]))).orderBy(desc(aiUsage.createdAt)).limit(5),
    db.select({ kind: connectors.kind, name: connectors.name, status: connectors.status, lastError: connectors.lastError }).from(connectors).where(eq(connectors.organizationId, o)).orderBy(connectors.kind),
    db.select().from(decisions).where(decWhere).orderBy(desc(decisions.createdAt)).limit(12),
    db.select({ n: sql<number>`count(*)::int` }).from(decisions).where(and(eq(decisions.organizationId, o), eq(decisions.outcome, NEEDS_APPROVAL), pid != null ? eq(decisions.productId, pid) : undefined)),
    db.select({ action: auditLog.action, target: auditLog.target, actorType: auditLog.actorType, at: auditLog.createdAt }).from(auditLog).where(and(eq(auditLog.organizationId, o), gte(auditLog.createdAt, since))).orderBy(desc(auditLog.createdAt)).limit(12),
    db.select({ at: sql<Date | null>`max(${workerHeartbeats.lastSeenAt})` }).from(workerHeartbeats),
    aiSpend(db, o),
  ]);
  const audience = audienceLines(await audienceSummary(db, o, now).catch(() => []), Math.max(1, Math.round(scope.days)));

  // Outreach readiness does live DNS checks; never let it stall the answer.
  let ready: boolean | null = null;
  let blockers: string[] = [];
  try {
    const r = await Promise.race([
      computeReadiness(db, org),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 6000).unref?.()),
    ]);
    ready = r.ready;
    blockers = r.blockers.map((b) => clip(b, 160)).slice(0, 8);
  } catch {
    ready = null;
  }

  const runBy = toMap(runStatus);
  const jobBy = toMap(jobCounts);
  const postBy = toMap(postStatus);
  const outBy = toMap(outStatus);
  const usageBy = toMap(usageStatus);
  const lastSeen = heartbeat?.at ? new Date(heartbeat.at) : null;

  const trusted: AssistantFacts["trusted"] = {
    org: { name: org.name, mode: org.mode, paused: org.paused, emergencyStop: org.emergencyStop, autonomyLevel: org.autonomyLevel },
    budget: { dailyMicros: Number(org.aiDailyBudgetMicros), monthlyMicros: Number(org.aiMonthlyBudgetMicros), spentTodayMicros: spend.todayMicros, spentMonthMicros: spend.monthMicros },
    runs: { byStatus: runBy, byAgent: toMap(runAgent) },
    jobs: { queued: jobBy.queued ?? 0, running: jobBy.running ?? 0, failedInWindow: jobBy.failed ?? 0, deadInWindow: jobBy.dead ?? 0, oldestQueuedAt: iso(oldestQueued?.at ? new Date(oldestQueued.at) : null) },
    workers: { lastSeenAt: iso(lastSeen), alive: !!lastSeen && now.getTime() - lastSeen.getTime() < 5 * 60_000 },
    posts: { byStatus: postBy, publishedInWindow: postsPublished.length, failedInWindow: postsFailed.length, scheduledUpcoming: postsUpcoming.length },
    campaigns: toMap(campaignStatus),
    strategies: toMap(strategyStatus),
    findingsNewInWindow: findingList.length,
    opportunities: toMap(oppStatus),
    businesses: toMap(bizStatus),
    outreach: { byStatus: outBy, sentInWindow: outRecent.filter((m) => m.status === "sent" && m.sentAt && m.sentAt >= since).length, ready, blockers },
    ai: { callsInWindow: Object.values(usageBy).reduce((a, b) => a + b, 0), blockedInWindow: usageBy.blocked ?? 0, errorsInWindow: usageBy.error ?? 0 },
    connectors: connectorRows.map((c) => ({ kind: c.kind, status: c.status })),
    decisionsWaiting: Number(waiting?.n ?? 0),
    audience,
  };

  const U: AssistantFacts["untrusted"] = [];
  const add = (source: string, lines: string[]) => lines.length && U.push({ source, lines });
  add("agent runs", runList.map((r) => `#${r.id} ${r.agent} ${r.status} at ${r.startedAt.toISOString()}: ${clip(r.task, 80)} | ${clip(r.summary, 220)}${r.error ? ` | error: ${clip(r.error, 160)}` : ""}`));
  add("agent decisions", decList.map((d) => `#${d.id} ${d.actor} ${d.category}/${d.action} -> ${d.outcome || "n/a"} (policy ${d.policyDecision || "n/a"}) at ${d.createdAt.toISOString()}: ${clip(d.rationale, 200)}`));
  add("job failures", jobFails.map((j) => `${j.kind} ${j.status} at ${j.at.toISOString()}: ${clip(j.err, 200)}`));
  add("published posts", postsPublished.map((p) => `#${p.id} ${p.channel} published ${iso(p.publishedAt)}: ${clip(p.body, 160)}${p.externalUrl ? ` | ${clip(p.externalUrl, 120)}` : ""}`));
  add("failed posts", postsFailed.map((p) => `#${p.id} ${p.channel} failed after ${p.publishAttempts} attempt(s), reason: ${clip(p.lastError, 220) || "none recorded"} | text: ${clip(p.body, 100)}`));
  add("upcoming scheduled posts", postsUpcoming.map((p) => `#${p.id} ${p.channel} scheduled ${iso(p.scheduledAt)}: ${clip(p.body, 120)}`));
  add("campaigns", campaignList.map((c) => `${c.name} [${c.status}] ${clip(c.goal, 120)}`));
  add("strategies", strategyList.map((s) => `${s.title} [${s.status}] ${clip(s.objective, 140)}`));
  add("findings", findingList.map((f) => `${f.agent}/${f.category} (${f.claimType}, confidence ${f.confidence}) ${clip(f.title, 120)}: ${clip(f.detail, 160)}`));
  add("opportunities", oppList.map((p) => `${clip(p.title, 120)} score ${p.score} [${p.status}]`));
  add("businesses touched", bizList.map((b) => `${clip(b.name, 80)} [${b.status}] score ${b.score} ${b.country}`));
  add("outreach messages", outRecent.map((m) => `step ${m.step} ${m.status}: ${clip(m.subject, 100)}${m.error ? ` | error: ${clip(m.error, 140)}` : ""}`));
  add("AI problems", usageBlocked.map((u) => `${u.agent} ${u.purpose}: ${clip(u.error, 200)}`));
  add("connector errors", connectorRows.filter((c) => c.lastError).map((c) => `${c.kind} ${c.name} [${c.status}]: ${clip(c.lastError, 200)}`));
  add("audit log", auditRows.map((a) => `${a.at.toISOString()} ${a.actorType} ${a.action} ${clip(a.target, 80)}`));
  add("outreach blockers", blockers);
  // What the owner taught Aura ("Add what you know"), so the CMO answers with it in mind.
  const ownerKnowledge = await db
    .select({ kind: knowledge.kind, title: knowledge.title, content: knowledge.content, status: knowledge.status })
    .from(knowledge)
    .where(and(eq(knowledge.organizationId, o), eq(knowledge.createdBy, "user"), pid != null ? or(eq(knowledge.productId, pid), isNull(knowledge.productId)) : undefined))
    .orderBy(desc(knowledge.createdAt))
    .limit(25);
  add("what the owner told us", ownerKnowledge.map((k) => `(${k.kind}, ${k.status}) ${clip(k.title, 140)}${k.content && k.content !== k.title ? `: ${clip(k.content, 300)}` : ""}`));

  return {
    scope: { ...scope, productName, since: since.toISOString(), now: now.toISOString() },
    trusted,
    untrusted: U,
  };
}

const usd = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;
const mapLine = (m: CountMap) => (Object.keys(m).length ? Object.entries(m).map(([k, v]) => `${k} ${v}`).join(", ") : "none");

/** The trusted half of the prompt: counts and states the system itself produced. */
export function trustedText(f: AssistantFacts): string {
  const t = f.trusted;
  const win = f.scope.days === 1 ? "the last 24 hours" : `the last ${f.scope.days} days`;
  return [
    `Organization: ${t.org.name}; mode ${t.org.mode}; autonomy level ${t.org.autonomyLevel}; paused: ${t.org.paused}; emergency stop: ${t.org.emergencyStop}`,
    `Scope: ${f.scope.agent ? `agent ${f.scope.agent}` : "all agents"}; ${f.scope.productName ? `product ${f.scope.productName}` : "all products"}; window ${win} (since ${f.scope.since}); now ${f.scope.now}`,
    `AI spend: today ${usd(t.budget.spentTodayMicros)} of ${usd(t.budget.dailyMicros)} daily budget; this month ${usd(t.budget.spentMonthMicros)} of ${usd(t.budget.monthlyMicros)} monthly budget (a budget of $0 means only free providers)`,
    `AI calls in window: ${t.ai.callsInWindow} (blocked ${t.ai.blockedInWindow}, errors ${t.ai.errorsInWindow})`,
    `Agent runs in window by status: ${mapLine(t.runs.byStatus)}; by agent: ${mapLine(t.runs.byAgent)}`,
    `Jobs: queued ${t.jobs.queued}, running ${t.jobs.running}, failed in window ${t.jobs.failedInWindow}, dead in window ${t.jobs.deadInWindow}, oldest queued run time ${t.jobs.oldestQueuedAt ?? "n/a"}`,
    `Worker: last heartbeat ${t.workers.lastSeenAt ?? "never"} (${t.workers.alive ? "alive" : "not running"})`,
    `Posts (all time) by status: ${mapLine(t.posts.byStatus)}; published in window ${t.posts.publishedInWindow}; failed in window ${t.posts.failedInWindow}; upcoming scheduled ${t.posts.scheduledUpcoming}`,
    `Campaigns: ${mapLine(t.campaigns)}; strategies: ${mapLine(t.strategies)}; opportunities: ${mapLine(t.opportunities)}; new findings in window (latest 8 shown): ${t.findingsNewInWindow}`,
    `Businesses: ${mapLine(t.businesses)}; outreach messages by status: ${mapLine(t.outreach.byStatus)}; sent in window: ${t.outreach.sentInWindow}`,
    `Outreach readiness gate: ${t.outreach.ready === null ? "could not be checked" : t.outreach.ready ? "READY" : `BLOCKED (${t.outreach.blockers.length} blocker(s), listed below)`}`,
    `Connectors: ${t.connectors.length ? t.connectors.map((c) => `${c.kind} ${c.status}`).join(", ") : "none connected"}`,
    `Decisions waiting for a person: ${t.decisionsWaiting}`,
    `Social followers: ${t.audience.length ? t.audience.join("; ") : "not measured yet (no follower snapshots)"}`,
  ].join("\n");
}

/** The full data section of the prompt. Outside-derived text is always wrapped in untrusted blocks. */
export function contextText(f: AssistantFacts): string {
  return [trustedText(f), ...f.untrusted.map((u) => untrustedBlock(u.source, u.lines.join("\n")))].join("\n\n");
}

/**
 * Deterministic update used when no AI answers: counts, the latest items and blockers, from the same facts.
 * Plain text only; the page renders it as text, so nothing in it can act as markup.
 */
export function templateUpdate(f: AssistantFacts, question = ""): string {
  const t = f.trusted;
  const win = f.scope.days === 1 ? "the last 24 hours" : `the last ${f.scope.days} days`;
  const who = f.scope.agent ? `Agent ${f.scope.agent}` : "All agents";
  const lines: string[] = [`${who}${f.scope.productName ? `, product ${f.scope.productName}` : ""}, ${win}. (Automatic summary built directly from your data.)`];
  const section = (title: string, rows: string[]) => {
    lines.push("", title);
    lines.push(...(rows.length ? rows.map((r) => `- ${r}`) : ["- No data."]));
  };
  const lineOf = (source: string) => f.untrusted.find((u) => u.source === source)?.lines ?? [];
  const q = question.toLowerCase();
  const only = (...words: string[]) => !q || words.some((w) => q.includes(w));
  const all = !q || !/(publish|post|outreach|email|spend|cost|budget|block|wait|fail|why)/.test(q);

  const blockers: string[] = [];
  if (t.org.emergencyStop) blockers.push("Emergency stop is ON: nothing external happens and no AI runs.");
  if (t.org.paused) blockers.push("The organization is paused: agents are not starting new work.");
  if (!t.workers.alive) blockers.push(`The background worker is not running (last heartbeat ${t.workers.lastSeenAt ?? "never"}), so queued jobs wait.`);
  if (t.decisionsWaiting) blockers.push(`${t.decisionsWaiting} decision(s) are waiting for your approval.`);
  if (t.jobs.deadInWindow || t.jobs.failedInWindow) blockers.push(`${t.jobs.failedInWindow} failed and ${t.jobs.deadInWindow} dead job(s) in this window.`);
  if (t.ai.blockedInWindow) blockers.push(`${t.ai.blockedInWindow} AI call(s) were blocked (budget, stop or setup).`);
  if (t.posts.failedInWindow) blockers.push(`${t.posts.failedInWindow} post(s) failed to publish.`);
  if (t.outreach.ready === false) blockers.push(`Outreach is blocked by ${t.outreach.blockers.length} readiness check(s).`);
  const down = t.connectors.filter((c) => c.status !== "operational");
  if (down.length) blockers.push(`Connector(s) not operational: ${down.map((c) => `${c.kind} (${c.status})`).join(", ")}.`);

  if (all || only("wait", "block", "fail", "why")) section("Waiting or blocked", blockers);
  if (all || only("did", "update", "today", "run", "agent")) {
    const runs = Object.keys(t.runs.byStatus).length ? `Agent runs: ${mapLine(t.runs.byStatus)}.` : "";
    section("Agent activity", [runs, ...lineOf("agent runs").slice(0, 6), ...lineOf("agent decisions").slice(0, 4)].filter(Boolean));
  }
  if (all || only("publish", "post", "why")) {
    section("Posts", [
      `Published in window: ${t.posts.publishedInWindow}; failed: ${t.posts.failedInWindow}; upcoming scheduled: ${t.posts.scheduledUpcoming}. All-time by status: ${mapLine(t.posts.byStatus)}.`,
      ...lineOf("published posts").slice(0, 4),
      ...lineOf("failed posts").slice(0, 4),
      ...lineOf("upcoming scheduled posts").slice(0, 3),
    ]);
  }
  if (all || only("outreach", "email", "business")) {
    section("Outreach", [
      `Businesses: ${mapLine(t.businesses)}. Messages: ${mapLine(t.outreach.byStatus)}. Sent in window: ${t.outreach.sentInWindow}.`,
      `Readiness gate: ${t.outreach.ready === null ? "could not be checked" : t.outreach.ready ? "ready" : "blocked"}.`,
      ...t.outreach.blockers.map((b) => `Blocker: ${b}`),
      ...lineOf("outreach messages").slice(0, 4),
    ]);
  }
  if (all || only("follow", "audience", "grow", "social")) {
    section("Audience", t.audience.length ? t.audience : ["Follower counts are not measured yet."]);
  }
  if (all || only("spend", "cost", "budget", "ai")) {
    section("AI spend", [
      `Today ${usd(t.budget.spentTodayMicros)} of ${usd(t.budget.dailyMicros)}; this month ${usd(t.budget.spentMonthMicros)} of ${usd(t.budget.monthlyMicros)}.`,
      `${t.ai.callsInWindow} AI call(s) in window, ${t.ai.blockedInWindow} blocked, ${t.ai.errorsInWindow} with errors.`,
      ...lineOf("AI problems").slice(0, 3),
    ]);
  }
  if (all) {
    section("Pipeline", [
      `Campaigns: ${mapLine(t.campaigns)}. Strategies: ${mapLine(t.strategies)}. Opportunities: ${mapLine(t.opportunities)}.`,
      `New findings in window: ${t.findingsNewInWindow}.`,
      ...lineOf("findings").slice(0, 3),
    ]);
  }
  return lines.join("\n");
}

export const isAgentKind = (v: unknown): v is AgentKind => typeof v === "string" && (AGENTS as readonly string[]).includes(v);
