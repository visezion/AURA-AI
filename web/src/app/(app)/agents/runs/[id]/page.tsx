import { and, desc, eq } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AGENT_NAMES, KnowledgePill, Pill, StatePill, prettyJson, timeAgo, usd } from "@/components/cc";
import { Card, CardTitle, Empty, PageHeader, formatDateTime } from "@/components/ui";
import { getDb } from "@/db";
import { actions, agentRuns, cycles, knowledge, products } from "@/db/schema";
import { requireSession } from "@/server/auth";

export const metadata: Metadata = { title: "Agent run" };
export const dynamic = "force-dynamic";

export default async function RunPage({ params }: { params: Promise<{ id: string }> }) {
  const { organization: org } = await requireSession();
  const { id } = await params;
  if (!/^\d+$/.test(id)) notFound();
  const runId = Number(id);
  const db = await getDb();

  const [row] = await db
    .select({ run: agentRuns, productName: products.name })
    .from(agentRuns)
    .leftJoin(products, eq(products.id, agentRuns.productId))
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.organizationId, org.id)));
  if (!row) notFound();
  const { run } = row;

  const [linkedActions, linkedKnowledge, cycle] = await Promise.all([
    db.select().from(actions).where(and(eq(actions.agentRunId, runId), eq(actions.organizationId, org.id))).orderBy(desc(actions.createdAt)),
    db.select().from(knowledge).where(and(eq(knowledge.agentRunId, runId), eq(knowledge.organizationId, org.id))).orderBy(desc(knowledge.createdAt)),
    run.cycleId
      ? db.select().from(cycles).where(and(eq(cycles.id, run.cycleId), eq(cycles.organizationId, org.id))).then((r) => r[0] ?? null)
      : Promise.resolve(null),
  ]);

  const seconds = run.finishedAt ? Math.max(0, Math.round((run.finishedAt.getTime() - run.startedAt.getTime()) / 1000)) : null;

  return (
    <>
      <PageHeader title={`${AGENT_NAMES[run.agent] ?? run.agent} run #${run.id}`} subtitle={run.task} action={<Link href="/agents" className="text-sm underline">Back to agents</Link>} />

      <div className="grid gap-5 lg:grid-cols-2">
        <Card>
          <CardTitle>What happened</CardTitle>
          <dl className="grid grid-cols-[8rem_1fr] gap-y-2 text-sm">
            <dt className="text-stone-500">Status</dt>
            <dd><StatePill status={run.status} /></dd>
            <dt className="text-stone-500">Product</dt>
            <dd>{row.productName ?? "—"}</dd>
            <dt className="text-stone-500">Started</dt>
            <dd>{formatDateTime(run.startedAt)} ({timeAgo(run.startedAt)})</dd>
            <dt className="text-stone-500">Duration</dt>
            <dd>{seconds === null ? "still running" : `${seconds}s`}</dd>
            <dt className="text-stone-500">Engine</dt>
            <dd>{run.usedAi ? "AI model" : "Templates (no AI used)"}</dd>
            <dt className="text-stone-500">AI cost</dt>
            <dd>{usd(run.costMicros)}</dd>
            <dt className="text-stone-500">Cycle</dt>
            <dd>
              {cycle ? (
                <>
                  Cycle #{cycle.id} <Pill tone="teal">{cycle.stage}</Pill> <StatePill status={cycle.status} />
                  {cycle.summary && <span className="block text-stone-600 dark:text-stone-400">{cycle.summary}</span>}
                </>
              ) : (
                "Not part of a cycle"
              )}
            </dd>
          </dl>
          <p className="mt-4 whitespace-pre-wrap text-sm text-stone-800 dark:text-stone-200">{run.summary || "No summary recorded."}</p>
          {run.error && (
            <div className="mt-4">
              <p className="text-sm font-semibold text-red-700 dark:text-red-400">Error</p>
              <pre className="mt-1 max-h-64 overflow-auto rounded bg-red-50 p-2 text-xs text-red-900 dark:bg-red-950/40 dark:text-red-200">{run.error}</pre>
            </div>
          )}
        </Card>

        <Card>
          <CardTitle>Output</CardTitle>
          {run.output == null ? (
            <Empty>This run produced no structured output.</Empty>
          ) : (
            <pre className="max-h-[32rem] overflow-auto rounded bg-stone-50 p-3 text-xs dark:bg-stone-950">{prettyJson(run.output, 20000)}</pre>
          )}
        </Card>

        <Card>
          <CardTitle>Actions it proposed</CardTitle>
          {linkedActions.length === 0 ? (
            <Empty>No actions came from this run.</Empty>
          ) : (
            <ul className="divide-y divide-stone-100 text-sm dark:divide-stone-800">
              {linkedActions.map((a) => (
                <li key={a.id} className="py-2">
                  <p className="font-medium">{a.title} <StatePill status={a.status} /></p>
                  <p className="text-xs text-stone-500">{a.type} · decision: {a.decision.replace("_", " ")}</p>
                  {a.reasons.length > 0 && <p className="text-xs text-stone-600 dark:text-stone-400">Why: {a.reasons.join("; ")}</p>}
                  {a.error && <p className="text-xs text-red-700 dark:text-red-400">{a.error}</p>}
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card>
          <CardTitle>Knowledge it created</CardTitle>
          {linkedKnowledge.length === 0 ? (
            <Empty>No knowledge was added by this run.</Empty>
          ) : (
            <ul className="divide-y divide-stone-100 text-sm dark:divide-stone-800">
              {linkedKnowledge.map((k) => (
                <li key={k.id} className="py-2">
                  <p className="font-medium">{k.title} <KnowledgePill status={k.status} /></p>
                  <p className="text-xs text-stone-500">{k.kind} · confidence {k.confidence}%</p>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </>
  );
}
