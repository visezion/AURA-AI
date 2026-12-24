import { desc, eq, gte, sql, and } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { StatePill, Pill, timeAgo, usd, type Tone } from "@/components/cc";
import { Card, PageHeader } from "@/components/ui";
import { getDb } from "@/db";
import { agentRuns } from "@/db/schema";
import { AGENT_ROLES, ROLE_GROUPS, type RoleStatus } from "@/lib/agent-roles";
import { requireSession } from "@/server/auth";
import { AGENT_NAMES } from "@/components/cc";

export const metadata: Metadata = { title: "AI Marketing Department" };
export const dynamic = "force-dynamic";

const STATUS_TONE: Record<RoleStatus, Tone> = { active: "green", partial: "amber", planned: "grey" };

export default async function DepartmentPage() {
  const { organization: org } = await requireSession();
  const db = await getDb();
  const weekAgo = new Date(Date.now() - 7 * 86_400_000);

  const [lastRuns, weekly] = await Promise.all([
    db.selectDistinctOn([agentRuns.agent]).from(agentRuns).where(eq(agentRuns.organizationId, org.id)).orderBy(agentRuns.agent, desc(agentRuns.startedAt)),
    db
      .select({
        agent: agentRuns.agent,
        n: sql<number>`count(*)::int`,
        cost: sql<number>`coalesce(sum(${agentRuns.costMicros}), 0)::float8`,
      })
      .from(agentRuns)
      .where(and(eq(agentRuns.organizationId, org.id), gte(agentRuns.startedAt, weekAgo)))
      .groupBy(agentRuns.agent),
  ]);

  const counts = { active: 0, partial: 0, planned: 0 };
  for (const r of AGENT_ROLES) counts[r.status]++;

  return (
    <>
      <PageHeader
        title="AI Marketing Department"
        subtitle="32 roles, each mapped to what Aura actually runs today. Several roles share one runtime agent, so their run counts overlap."
        action={<Link href="/agents" className="text-sm text-teal-700 underline dark:text-teal-400">All agent runs</Link>}
      />
      <div className="mb-6 flex flex-wrap gap-2 text-sm">
        <Pill tone="green">{counts.active} active</Pill>
        <Pill tone="amber">{counts.partial} partial</Pill>
        <Pill tone="grey">{counts.planned} planned</Pill>
      </div>

      <div className="space-y-8">
        {ROLE_GROUPS.map((group) => {
          const roles = AGENT_ROLES.filter((r) => r.group === group);
          if (!roles.length) return null;
          return (
            <section key={group} aria-labelledby={`g-${group}`}>
              <h2 id={`g-${group}`} className="mb-3 text-sm font-semibold uppercase tracking-wide text-stone-500 dark:text-stone-400">{group}</h2>
              <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                {roles.map((r) => {
                  const last = lastRuns
                    .filter((x) => r.agents.includes(x.agent))
                    .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())[0];
                  const w = weekly.filter((x) => r.agents.includes(x.agent));
                  const runs = w.reduce((s, x) => s + x.n, 0);
                  const cost = w.reduce((s, x) => s + x.cost, 0);
                  return (
                    <Card key={r.id} className="flex flex-col">
                      <div className="flex items-start justify-between gap-2">
                        <h3 className="text-base font-semibold text-stone-900 dark:text-stone-50">{r.name}</h3>
                        <Pill tone={STATUS_TONE[r.status]}>{r.status}</Pill>
                      </div>
                      <p className="mt-1 text-sm text-stone-600 dark:text-stone-400">{r.purpose}</p>
                      {r.note && <p className="mt-2 rounded-lg bg-stone-50 p-2 text-xs text-stone-600 dark:bg-stone-800 dark:text-stone-300">{r.note}</p>}
                      <div className="mt-3 space-y-1 text-sm">
                        {r.agents.length === 0 ? (
                          <p className="text-xs text-stone-500">No agent runs of its own{r.status === "active" ? " (runs inside other code paths)" : ""}.</p>
                        ) : last ? (
                          <>
                            <p>
                              Last run: <StatePill status={last.status} /> <span className="text-stone-500">{timeAgo(last.startedAt)}</span>
                            </p>
                            <p className="text-xs text-stone-500">
                              {runs} {runs === 1 ? "run" : "runs"} in 7 days · AI cost {usd(cost)}
                            </p>
                          </>
                        ) : (
                          <p className="text-xs text-stone-500">Has not run yet.</p>
                        )}
                        {r.agents.length > 0 && (
                          <p className="text-xs text-stone-500">
                            Runtime:{" "}
                            {r.agents.map((a, i) => (
                              <span key={a}>
                                {i > 0 && ", "}
                                <Link href={`/agents?agent=${a}`} className="underline">{AGENT_NAMES[a] ?? a}</Link>
                              </span>
                            ))}
                          </p>
                        )}
                      </div>
                      <Link href={r.page.href} className="mt-auto pt-3 text-sm font-medium text-teal-700 underline dark:text-teal-400">
                        {r.page.label}
                      </Link>
                    </Card>
                  );
                })}
              </div>
            </section>
          );
        })}
      </div>
    </>
  );
}
