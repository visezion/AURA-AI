import { and, asc, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import type { Metadata } from "next";
import { cancelJobAction, retryJobAction } from "@/app/(app)/control/actions";
import { ConfirmButton, SubmitButton } from "@/components/client";
import { Callout, Pill, StatePill, td, th, tableCls, tableWrap, rowCls, timeAgo, usd } from "@/components/cc";
import { Card, CardTitle, Empty, PageHeader, btnDanger, btnSecondary } from "@/components/ui";
import { getDb } from "@/db";
import { aiProviders, aiUsage, jobs, workerHeartbeats } from "@/db/schema";
import { JOB_STATUSES } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { STATE_TONE, connectorMatrix } from "@/server/autonomy/connector-status";

export const metadata: Metadata = { title: "System health" };
export const dynamic = "force-dynamic";

export default async function HealthPage() {
  const { organization: org, role } = await requireSession();
  const isAdmin = hasRole(role, "admin");
  const db = await getDb();
  const o = org.id;

  let dbOk = true;
  let latency = 0;
  const t0 = performance.now();
  try {
    await db.execute(sql`select 1`);
    latency = Math.round(performance.now() - t0);
  } catch {
    dbOk = false;
  }

  const now = Date.now();
  const dayStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()));
  const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
  const spendSince = (from: Date) =>
    db
      .select({ v: sql<number>`coalesce(sum(${aiUsage.costMicros}), 0)::float8` })
      .from(aiUsage)
      .where(and(eq(aiUsage.organizationId, o), inArray(aiUsage.status, ["ok", "reserved"]), gte(aiUsage.createdAt, from)));
  const [workers, counts, [oldest], [system], dead, running, providers, matrix, perKind, failed24, [lastAuto], [nextAuto], [spendDay], [spendMonth]] = await Promise.all([
    db.select().from(workerHeartbeats).orderBy(desc(workerHeartbeats.lastSeenAt)),
    db.select({ status: jobs.status, n: sql<number>`count(*)::int` }).from(jobs).where(eq(jobs.organizationId, o)).groupBy(jobs.status),
    db.select({ runAt: jobs.runAt }).from(jobs).where(and(eq(jobs.organizationId, o), eq(jobs.status, "queued"))).orderBy(asc(jobs.runAt)).limit(1),
    db.select({ n: sql<number>`count(*)::int` }).from(jobs).where(isNull(jobs.organizationId)),
    db.select().from(jobs).where(and(eq(jobs.organizationId, o), eq(jobs.status, "dead"))).orderBy(desc(jobs.updatedAt)).limit(20),
    db.select().from(jobs).where(and(eq(jobs.organizationId, o), eq(jobs.status, "running"))).orderBy(desc(jobs.updatedAt)).limit(20),
    db.select().from(aiProviders).where(eq(aiProviders.organizationId, o)).orderBy(aiProviders.name),
    connectorMatrix(db, o),
    db
      .select({ kind: jobs.kind, n: sql<number>`count(*)::int`, oldest: sql<Date>`min(${jobs.runAt})` })
      .from(jobs)
      .where(and(eq(jobs.organizationId, o), eq(jobs.status, "queued")))
      .groupBy(jobs.kind)
      .orderBy(jobs.kind),
    db
      .select()
      .from(jobs)
      .where(and(eq(jobs.organizationId, o), inArray(jobs.status, ["dead", "failed"]), gte(jobs.updatedAt, new Date(Date.now() - 86_400_000))))
      .orderBy(desc(jobs.updatedAt))
      .limit(30),
    db.select().from(jobs).where(and(eq(jobs.kind, "growth.autopilot"), eq(jobs.status, "succeeded"))).orderBy(desc(jobs.finishedAt)).limit(1),
    db.select().from(jobs).where(and(eq(jobs.kind, "growth.autopilot"), eq(jobs.status, "queued"))).orderBy(asc(jobs.runAt)).limit(1),
    spendSince(dayStart),
    spendSince(monthStart),
  ]);
  const dayMicros = spendDay?.v ?? 0;
  const monthMicros = spendMonth?.v ?? 0;
  const healthy = workers.filter((w) => now - w.lastSeenAt.getTime() <= 60_000);
  const countOf = (s: string) => counts.find((c) => c.status === s)?.n ?? 0;
  const overdue = oldest && oldest.runAt.getTime() < now - 60_000 ? oldest.runAt : null;

  return (
    <>
      <PageHeader title="System health" subtitle="Whether Aura's engine is running, and what is stuck." />

      {healthy.length === 0 && (
        <Callout tone="red" title="No worker is running">
          Queued work will not be picked up until a worker starts. Start the worker process, then reload this page.
        </Callout>
      )}
      {overdue && healthy.length > 0 && (
        <Callout title="Work is waiting">The oldest queued job was due {timeAgo(overdue)}. Workers may be busy or stuck.</Callout>
      )}

      <div className="grid gap-5 lg:grid-cols-2">
        <Card>
          <CardTitle>Database</CardTitle>
          <p className="text-sm">
            {dbOk ? <Pill tone="green">ok</Pill> : <Pill tone="red">unreachable</Pill>} {dbOk && <span className="text-stone-500">query took {latency} ms</span>}
          </p>
        </Card>

        <Card>
          <CardTitle>Workers</CardTitle>
          {workers.length === 0 ? (
            <Empty>No worker has ever reported in.</Empty>
          ) : (
            <ul className="divide-y divide-stone-100 text-sm dark:divide-stone-800">
              {workers.map((w) => {
                const ok = now - w.lastSeenAt.getTime() <= 60_000;
                return (
                  <li key={w.workerId} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                    <span><code className="text-xs">{w.workerId}</code> {ok ? <Pill tone="green">alive</Pill> : <Pill tone="red">stale</Pill>}</span>
                    <span className="text-xs text-stone-500">seen {timeAgo(w.lastSeenAt)} · {w.jobsDone} jobs done</span>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>

        <Card>
          <CardTitle>Job queue</CardTitle>
          <ul className="flex flex-wrap gap-3 text-sm">
            {JOB_STATUSES.map((s) => (
              <li key={s}><StatePill status={s} /> <strong>{countOf(s)}</strong></li>
            ))}
          </ul>
          <p className="mt-3 text-sm text-stone-600 dark:text-stone-400">
            Oldest queued job: {oldest ? `due ${timeAgo(oldest.runAt)}` : "none waiting"}.
          </p>
          <p className="mt-1 text-xs text-stone-500">Your organisation’s jobs only. {system?.n ?? 0} shared system jobs exist and are not listed.</p>
        </Card>

        <Card>
          <CardTitle>AI providers</CardTitle>
          {providers.length === 0 ? (
            <Empty>No AI provider configured. Aura uses templates.</Empty>
          ) : (
            <ul className="divide-y divide-stone-100 text-sm dark:divide-stone-800">
              {providers.map((p) => (
                <li key={p.id} className="py-1.5">
                  <span className="font-medium">{p.name}</span> <span className="text-xs text-stone-500">{p.kind} · {p.billing}</span>{" "}
                  {!p.enabled ? <Pill>disabled</Pill> : p.lastCheckAt === null ? <Pill>never checked</Pill> : p.lastCheckOk ? <Pill tone="green">ok</Pill> : <Pill tone="red">failing</Pill>}
                  {p.lastCheckAt && <span className="text-xs text-stone-500"> checked {timeAgo(p.lastCheckAt)}</span>}
                  {p.lastError && !p.lastCheckOk && <p className="text-xs text-red-700 dark:text-red-400">{p.lastError}</p>}
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card>
          <CardTitle>Queue by kind</CardTitle>
          {perKind.length === 0 ? (
            <Empty>Nothing is queued.</Empty>
          ) : (
            <ul className="divide-y divide-stone-100 text-sm dark:divide-stone-800">
              {perKind.map((k) => (
                <li key={k.kind} className="flex items-center justify-between gap-2 py-1.5">
                  <code className="text-xs">{k.kind}</code>
                  <span className="text-xs text-stone-500">{k.n} queued · oldest due {timeAgo(new Date(k.oldest))}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card>
          <CardTitle>Autopilot and AI spend</CardTitle>
          <p className="text-sm">Last autopilot run: {lastAuto?.finishedAt ? timeAgo(lastAuto.finishedAt) : "never"}. Next: {nextAuto ? timeAgo(nextAuto.runAt) : "not scheduled"}.</p>
          <p className="mt-2 text-sm">
            AI spend today {usd(dayMicros)} of {org.aiDailyBudgetMicros > 0 ? usd(org.aiDailyBudgetMicros) : "no paid budget"}
            {org.aiDailyBudgetMicros > 0 && dayMicros >= org.aiDailyBudgetMicros && <> <Pill tone="red">over budget</Pill></>}
          </p>
          <p className="mt-1 text-sm">
            This month {usd(monthMicros)} of {org.aiMonthlyBudgetMicros > 0 ? usd(org.aiMonthlyBudgetMicros) : "no paid budget"}
            {org.aiMonthlyBudgetMicros > 0 && monthMicros >= org.aiMonthlyBudgetMicros && <> <Pill tone="red">over budget</Pill></>}
          </p>
        </Card>

        <Card className="lg:col-span-2">
          <CardTitle>Failed jobs, last 24 hours ({failed24.length})</CardTitle>
          {failed24.length === 0 ? (
            <Empty>No jobs failed in the last 24 hours.</Empty>
          ) : (
            <ul className="divide-y divide-stone-100 dark:divide-stone-800">
              {failed24.map((j) => (
                <li key={j.id} className="py-2 text-sm">
                  <p>#{j.id} <code className="text-xs">{j.kind}</code> <span className="text-xs text-stone-500">{timeAgo(j.updatedAt)} · {j.attempts}/{j.maxAttempts} attempts</span></p>
                  <p className="break-words text-xs text-red-700 dark:text-red-400">{j.lastError ?? "No error recorded."}</p>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card className="lg:col-span-2">
          <CardTitle>Connector status</CardTitle>
          <div className={tableWrap}>
            <table className={tableCls}>
              <caption className="sr-only">Status of each publishing and email channel</caption>
              <thead>
                <tr>
                  <th scope="col" className={th}>Channel</th>
                  <th scope="col" className={th}>Status</th>
                  <th scope="col" className={th}>Detail</th>
                </tr>
              </thead>
              <tbody className={rowCls}>
                {matrix.map((m) => (
                  <tr key={m.channel}>
                    <td className={td}>{m.label}</td>
                    <td className={td}><Pill tone={STATE_TONE[m.state]}>{m.state}</Pill></td>
                    <td className={td}>{m.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-xs text-stone-500">“Live” needs a real publish or send within 30 days; a passed connection test alone is “tested”.</p>
        </Card>

        <Card className="lg:col-span-2">
          <CardTitle>Running jobs</CardTitle>
          {running.length === 0 ? (
            <Empty>No jobs are running.</Empty>
          ) : (
            <div className={tableWrap}>
              <table className={tableCls}>
                <caption className="sr-only">Running jobs</caption>
                <thead>
                  <tr>
                    <th scope="col" className={th}>Job</th>
                    <th scope="col" className={th}>Worker</th>
                    <th scope="col" className={th}>Updated</th>
                    <th scope="col" className={th}>Attempt</th>
                    <th scope="col" className={th}><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody className={rowCls}>
                  {running.map((j) => (
                    <tr key={j.id}>
                      <td className={td}>#{j.id} <code className="text-xs">{j.kind}</code></td>
                      <td className={td}>{j.lockedBy ?? "—"}</td>
                      <td className={td}>{timeAgo(j.heartbeatAt ?? j.updatedAt)}</td>
                      <td className={td}>{j.attempts}/{j.maxAttempts}</td>
                      <td className={td}>
                        {isAdmin && (
                          <form action={cancelJobAction.bind(null, j.id)}>
                            <ConfirmButton className={btnDanger} message="Cancel this running job?">Cancel</ConfirmButton>
                          </form>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card className="lg:col-span-2">
          <CardTitle>Dead-lettered jobs (last 20)</CardTitle>
          {dead.length === 0 ? (
            <Empty>No jobs have failed permanently.</Empty>
          ) : (
            <ul className="divide-y divide-stone-100 dark:divide-stone-800">
              {dead.map((j) => (
                <li key={j.id} className="flex flex-wrap items-start justify-between gap-3 py-3 text-sm">
                  <div className="min-w-0 flex-1">
                    <p>#{j.id} <code className="text-xs">{j.kind}</code> <span className="text-xs text-stone-500">failed {timeAgo(j.finishedAt ?? j.updatedAt)} after {j.attempts} attempts</span></p>
                    <p className="break-words text-xs text-red-700 dark:text-red-400">{j.lastError ?? "No error recorded."}</p>
                  </div>
                  {isAdmin && (
                    <form action={retryJobAction.bind(null, j.id)}>
                      <SubmitButton className={btnSecondary} pendingText="Retrying…">Retry</SubmitButton>
                    </form>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </>
  );
}
