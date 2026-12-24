import { and, desc, eq, gte, sql } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { runAgentForm } from "@/app/(app)/control/actions";
import { SubmitButton } from "@/components/client";
import { AGENT_NAMES, StatePill, pillLink, prettyJson, td, th, tableCls, tableWrap, rowCls, timeAgo, usd } from "@/components/cc";
import { Card, CardTitle, Empty, PageHeader, btnSecondary, input } from "@/components/ui";
import { getDb } from "@/db";
import { AGENTS, agentRuns, products } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";

export const metadata: Metadata = { title: "Agents" };
export const dynamic = "force-dynamic";

const DUTIES: Record<string, string> = {
  market: "Researches the market, competitors and audiences, and labels what it finds as verified, assumption or recommendation.",
  strategy: "Turns research and objectives into a plan: angles, channels and a posting schedule.",
  content: "Drafts posts from the plan, checks them against verified facts and policy, and publishes or queues them.",
  sales: "Scores leads, sends welcome and follow-up emails within policy, and suggests prospects to verify.",
  performance: "Measures what worked, records lessons and adjusts the next plan.",
  orchestrator: "Runs the cycle in order, starts agents, and stops when budget, policy or a stop control says so.",
};
const ORDER = ["market", "strategy", "content", "sales", "performance", "orchestrator"] as const;

export default async function AgentsPage({ searchParams }: { searchParams: Promise<{ agent?: string }> }) {
  const { organization: org, role } = await requireSession();
  const { agent: agentParam } = await searchParams;
  const filter = (AGENTS as readonly string[]).includes(agentParam ?? "") ? (agentParam as (typeof AGENTS)[number]) : null;
  const db = await getDb();
  const o = org.id;
  const weekAgo = new Date(Date.now() - 7 * 86_400_000);

  const [lastRuns, weekly, productList, runs] = await Promise.all([
    db
      .selectDistinctOn([agentRuns.agent])
      .from(agentRuns)
      .where(eq(agentRuns.organizationId, o))
      .orderBy(agentRuns.agent, desc(agentRuns.startedAt)),
    db
      .select({
        agent: agentRuns.agent,
        n: sql<number>`count(*)::int`,
        cost: sql<number>`coalesce(sum(${agentRuns.costMicros}), 0)::float8`,
        ai: sql<number>`count(*) filter (where ${agentRuns.usedAi})::int`,
      })
      .from(agentRuns)
      .where(and(eq(agentRuns.organizationId, o), gte(agentRuns.startedAt, weekAgo)))
      .groupBy(agentRuns.agent),
    db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, o)).orderBy(products.name),
    db
      .select({ run: agentRuns, productName: products.name })
      .from(agentRuns)
      .leftJoin(products, eq(products.id, agentRuns.productId))
      .where(and(eq(agentRuns.organizationId, o), filter ? eq(agentRuns.agent, filter) : undefined))
      .orderBy(desc(agentRuns.startedAt))
      .limit(50),
  ]);
  const canRun = hasRole(role, "editor") && productList.length > 0;

  return (
    <>
      <PageHeader title="Agents" subtitle="Five specialists and an orchestrator. Each run records what it did, why, and what it cost." />

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {ORDER.map((a) => {
          const last = lastRuns.find((r) => r.agent === a);
          const w = weekly.find((r) => r.agent === a);
          return (
            <Card key={a}>
              <h2 className="text-base font-semibold text-stone-900 dark:text-stone-50">{AGENT_NAMES[a]}</h2>
              <p className="mt-1 text-sm text-stone-600 dark:text-stone-400">{DUTIES[a]}</p>
              <div className="mt-3 space-y-1 text-sm">
                {last ? (
                  <>
                    <p>
                      Last run: <StatePill status={last.status} /> <span className="text-stone-500">{timeAgo(last.startedAt)}</span>
                    </p>
                    <p className="text-stone-600 dark:text-stone-400">{last.summary || last.task}</p>
                  </>
                ) : (
                  <p className="text-stone-500">Has not run yet.</p>
                )}
                <p className="text-xs text-stone-500">
                  Last 7 days: {w?.n ?? 0} runs · AI cost {usd(w?.cost ?? 0)} ·{" "}
                  {!w?.n ? "no runs" : w.ai === 0 ? "templates only" : w.ai === w.n ? "AI used" : `AI in ${w.ai} of ${w.n} runs, templates otherwise`}
                </p>
                <Link href={`/agents?agent=${a}`} className="text-xs text-teal-700 underline dark:text-teal-400">Show its runs</Link>
              </div>
            </Card>
          );
        })}
      </div>

      {canRun && (
        <Card className="mt-6">
          <CardTitle>Run an agent now</CardTitle>
          <form action={runAgentForm} className="flex flex-wrap items-end gap-3">
            <div>
              <label htmlFor="run-product" className="mb-1 block text-sm font-medium">Product</label>
              <select id="run-product" name="productId" className={input} required>
                {productList.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="run-agent" className="mb-1 block text-sm font-medium">Agent</label>
              <select id="run-agent" name="agent" className={input} required>
                {ORDER.filter((a) => a !== "orchestrator").map((a) => (
                  <option key={a} value={a}>{AGENT_NAMES[a]}</option>
                ))}
              </select>
            </div>
            <SubmitButton className={btnSecondary} pendingText="Queuing…">Run now</SubmitButton>
          </form>
          <p className="mt-2 text-xs text-stone-500">The run is queued and picked up by a worker. It may take a moment to appear below.</p>
        </Card>
      )}

      <Card className="mt-6">
        <CardTitle>Runs{filter ? `: ${AGENT_NAMES[filter]}` : ""}</CardTitle>
        <nav aria-label="Filter by agent" className="mb-4 flex flex-wrap gap-2">
          <Link href="/agents" className={pillLink(!filter)}>All</Link>
          {ORDER.map((a) => (
            <Link key={a} href={`/agents?agent=${a}`} className={pillLink(filter === a)} aria-current={filter === a ? "page" : undefined}>
              {AGENT_NAMES[a]}
            </Link>
          ))}
        </nav>
        {runs.length === 0 ? (
          <Empty>No runs yet.</Empty>
        ) : (
          <div className={tableWrap}>
            <table className={tableCls}>
              <caption className="sr-only">Latest 50 agent runs</caption>
              <thead>
                <tr>
                  <th scope="col" className={th}>When</th>
                  <th scope="col" className={th}>Agent</th>
                  <th scope="col" className={th}>Product</th>
                  <th scope="col" className={th}>Status</th>
                  <th scope="col" className={th}>What happened</th>
                  <th scope="col" className={th}>Engine</th>
                  <th scope="col" className={th}>Cost</th>
                </tr>
              </thead>
              <tbody className={rowCls}>
                {runs.map(({ run, productName }) => (
                  <tr key={run.id}>
                    <td className={`${td} whitespace-nowrap`}>{timeAgo(run.startedAt)}</td>
                    <td className={td}><Link href={`/agents/runs/${run.id}`} className="underline">{AGENT_NAMES[run.agent] ?? run.agent}</Link></td>
                    <td className={td}>{productName ?? "—"}</td>
                    <td className={td}><StatePill status={run.status} /></td>
                    <td className={td}>
                      <p>{run.summary || run.task}</p>
                      {run.error && <p className="mt-1 text-xs text-red-700 dark:text-red-400">{run.error.slice(0, 200)}</p>}
                      {run.output != null && (
                        <details className="mt-1">
                          <summary className="cursor-pointer text-xs text-teal-700 dark:text-teal-400">Output</summary>
                          <pre className="mt-1 max-h-64 overflow-auto rounded bg-stone-50 p-2 text-xs dark:bg-stone-950">{prettyJson(run.output)}</pre>
                        </details>
                      )}
                    </td>
                    <td className={td}>{run.usedAi ? "AI" : "Templates"}</td>
                    <td className={`${td} whitespace-nowrap`}>{usd(run.costMicros)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
