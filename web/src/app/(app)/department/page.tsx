import { desc, eq, gte, sql, and } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { AGENT_NAMES, Pill, timeAgo, usd, type Tone } from "@/components/cc";
import { PageHeader } from "@/components/ui";
import { getDb } from "@/db";
import { agentRuns } from "@/db/schema";
import { AGENT_ROLES, ROLE_GROUPS, type AgentRole, type RoleGroup, type RoleStatus } from "@/lib/agent-roles";
import { requireSession } from "@/server/auth";
import s from "./org-chart.module.css";

export const metadata: Metadata = { title: "AI Marketing Department" };
export const dynamic = "force-dynamic";

const STATUS_TONE: Record<RoleStatus, Tone> = { active: "green", partial: "amber", planned: "grey" };

/** Role status on the node's left edge: solid when it runs, amber when partly built, dashed when planned. */
const NODE_EDGE: Record<RoleStatus, string> = {
  active: "border-l-emerald-500 dark:border-l-emerald-500",
  partial: "border-l-amber-500 dark:border-l-amber-500",
  planned: "border-l-stone-300 border-dashed dark:border-l-stone-600",
};

/** Colour of the last run's outcome. */
const RUN_DOT: Record<string, string> = {
  succeeded: "bg-emerald-500",
  failed: "bg-red-500",
  blocked: "bg-amber-500",
  running: "bg-sky-500 animate-pulse",
};

const DEPT_BLURB: Record<RoleGroup, string> = {
  Leadership: "",
  Intelligence: "Researches markets, competitors, customers and pricing.",
  Strategy: "Turns research into positioning and plans.",
  "Content & channels": "Writes and publishes across channels.",
  Growth: "Finds audiences, partners and better conversion.",
  "Sales & revenue": "Qualifies leads and follows up.",
  Governance: "Checks every action against brand, quality and budget rules.",
  Learning: "Measures results and remembers what worked.",
};

const MODE_LABEL: Record<string, string> = { manual: "Manual", assisted: "Assisted", autonomous: "Autonomous", safe_test: "Safe test" };

type Stats = { last?: { status: string; startedAt: Date }; runs: number; cost: number };

export default async function DepartmentPage() {
  const { organization: org, user } = await requireSession();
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

  const stats = (r: AgentRole): Stats => {
    const last = lastRuns.filter((x) => r.agents.includes(x.agent)).sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())[0];
    const w = weekly.filter((x) => r.agents.includes(x.agent));
    return { last, runs: w.reduce((n, x) => n + x.n, 0), cost: w.reduce((n, x) => n + x.cost, 0) };
  };

  const counts = { active: 0, partial: 0, planned: 0 };
  for (const r of AGENT_ROLES) counts[r.status]++;
  const byGroup = (g: RoleGroup) => AGENT_ROLES.filter((r) => r.group === g);
  const [cmo, director, ...otherLeaders] = byGroup("Leadership");
  const departments = ROLE_GROUPS.filter((g) => g !== "Leadership" && g !== "Governance" && byGroup(g).length > 0);
  const governance = byGroup("Governance");

  return (
    <>
      <PageHeader
        title="AI Marketing Department"
        subtitle={`${AGENT_ROLES.length} roles in one reporting line, each mapped to what Aura actually runs today. Several roles share one runtime agent, so their run counts overlap. Select a role for details.`}
        action={<Link href="/agents" className="text-sm text-teal-700 underline dark:text-teal-400">All agent runs</Link>}
      />

      <div className="mb-6 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-stone-600 dark:text-stone-400">
        <span className="flex flex-wrap gap-2 text-sm">
          <Pill tone="green">{counts.active} active</Pill>
          <Pill tone="amber">{counts.partial} partial</Pill>
          <Pill tone="grey">{counts.planned} planned</Pill>
        </span>
        <span className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-full bg-emerald-500" />last run succeeded</span>
        <span className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-full bg-amber-500" />blocked</span>
        <span className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-full bg-red-500" />failed</span>
        <span className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-full bg-stone-300 dark:bg-stone-600" />not run</span>
        <span className="flex items-center gap-1.5"><span className="w-5 border-t-2 border-dashed border-stone-400" />oversight</span>
      </div>

      <div className={s.chart}>
        {/* Level 0: the person in charge */}
        <div className="mx-auto max-w-xs">
          <Link
            href="/settings/policies"
            className="block rounded-2xl border-2 border-teal-600 bg-white px-4 py-3 text-center shadow-sm transition hover:shadow-md dark:border-teal-500 dark:bg-stone-900"
          >
            <span className="mx-auto mb-1 flex h-9 w-9 items-center justify-center rounded-full bg-teal-600 text-sm font-semibold text-white">
              {(user.name || user.email).slice(0, 1).toUpperCase()}
            </span>
            <span className="block text-sm font-semibold text-stone-900 dark:text-stone-50">You · Owner</span>
            <span className="block truncate text-xs text-stone-500">{org.name}</span>
            <span className="mt-1 block text-xs text-teal-700 dark:text-teal-400">
              {MODE_LABEL[org.mode] ?? org.mode} mode · autonomy level {org.autonomyLevel}
            </span>
          </Link>
        </div>
        <div className={s.vline} />

        {/* Level 1: CMO, with Governance as a staff function beside it */}
        <div className={s.execRow}>
          <div className={s.execCenter}>
            {cmo && <ExecNode role={cmo} stats={stats(cmo)} />}
            <div className={s.execFill} />
          </div>
          {governance.length > 0 && (
            <div className={s.staff}>
              <div className="rounded-2xl border-2 border-dashed border-stone-300 bg-stone-50/80 p-3 dark:border-stone-700 dark:bg-stone-900/60">
                <p className="text-xs font-semibold uppercase tracking-wide text-stone-500 dark:text-stone-400">Governance · oversight</p>
                <p className="mb-2 text-xs text-stone-500">{DEPT_BLURB.Governance}</p>
                <div className="grid gap-2 sm:grid-cols-1">
                  {governance.map((r) => (
                    <RoleNode key={r.id} role={r} stats={stats(r)} />
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Level 2: Marketing Director (and any other leadership roles) */}
        {(director || otherLeaders.length > 0) && (
          <>
            <div className={s.vline} />
            <div className="mx-auto max-w-xs space-y-2">
              {[director, ...otherLeaders].filter(Boolean).map((r) => (
                <ExecNode key={r!.id} role={r!} stats={stats(r!)} />
              ))}
            </div>
          </>
        )}

        {/* Level 3: departments and their agents */}
        <div className={`${s.vline} ${s.deptsLink}`} />
        <ul className={s.depts} style={{ ["--cols" as string]: departments.length }}>
          {departments.map((g) => {
            const roles = byGroup(g);
            const live = roles.filter((r) => r.status === "active").length;
            const runs = roles.reduce((n, r) => n + stats(r).runs, 0);
            return (
              <li key={g} className={s.dept} aria-labelledby={`dept-${g}`}>
                <div className={`${s.deptHead} flex flex-col rounded-xl bg-stone-900 px-3 py-2.5 text-white shadow-sm dark:bg-stone-100 dark:text-stone-900`}>
                  <h2 id={`dept-${g}`} className="text-sm font-semibold">{g}</h2>
                  <p className="mt-0.5 text-[11px] leading-snug opacity-75">{DEPT_BLURB[g]}</p>
                  <p className="mt-auto pt-1.5 text-[11px] font-medium opacity-90">
                    {roles.length} agents · {live} active · {runs} runs/7d
                  </p>
                </div>
                <ul className={s.members}>
                  {roles.map((r) => (
                    <li key={r.id} className={s.member}>
                      <RoleNode role={r} stats={stats(r)} />
                    </li>
                  ))}
                </ul>
              </li>
            );
          })}
        </ul>
      </div>
    </>
  );
}

function runLine(role: AgentRole, st: Stats): string {
  if (role.agents.length === 0) return role.status === "active" ? "Runs inside other agents" : "No runs of its own";
  if (!st.last) return "Has not run yet";
  return `${timeAgo(st.last.startedAt)} · ${st.runs} ${st.runs === 1 ? "run" : "runs"}/7d`;
}

function Dot({ st }: { st: Stats }) {
  const cls = st.last ? (RUN_DOT[st.last.status] ?? "bg-stone-400") : "bg-stone-300 dark:bg-stone-600";
  return <span className={`h-2 w-2 shrink-0 rounded-full ${cls}`} title={st.last ? `Last run ${st.last.status}` : "Not run"} />;
}

function Details({ role, st }: { role: AgentRole; st: Stats }) {
  return (
    <div className="space-y-2 border-t border-stone-100 px-3 pb-3 pt-2 text-xs text-stone-600 dark:border-stone-800 dark:text-stone-400">
      <p className="text-stone-700 dark:text-stone-300">{role.purpose}</p>
      {role.note && <p className="rounded-lg bg-stone-50 p-2 dark:bg-stone-800 dark:text-stone-300">{role.note}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Pill tone={STATUS_TONE[role.status]}>{role.status}</Pill>
        {st.last && <span>Last run {st.last.status}</span>}
        {st.runs > 0 && <span>AI cost {usd(st.cost)} / 7d</span>}
      </div>
      {role.agents.length > 0 && (
        <p>
          Runtime:{" "}
          {role.agents.map((a, i) => (
            <span key={a}>
              {i > 0 && ", "}
              <Link href={`/agents?agent=${a}`} className="underline">{AGENT_NAMES[a] ?? a}</Link>
            </span>
          ))}
        </p>
      )}
      <Link href={role.page.href} className="inline-block font-medium text-teal-700 underline dark:text-teal-400">
        Open {role.page.label} →
      </Link>
    </div>
  );
}

function Chevron() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden className="h-4 w-4 shrink-0 text-stone-400 transition-transform group-open:rotate-180">
      <path d="M5 7.5 10 12.5 15 7.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** A department member: compact box, expands to the full role card. */
function RoleNode({ role, stats: st }: { role: AgentRole; stats: Stats }) {
  return (
    <details
      className={`group rounded-lg border border-l-4 border-stone-200 bg-white shadow-sm open:shadow-md dark:border-stone-800 dark:bg-stone-900 ${NODE_EDGE[role.status]} ${role.status === "planned" ? "opacity-75" : ""}`}
    >
      <summary className="flex cursor-pointer list-none items-start gap-2 px-3 py-2 [&::-webkit-details-marker]:hidden">
        <span className="mt-1.5"><Dot st={st} /></span>
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] font-medium leading-snug text-stone-900 dark:text-stone-50">{role.name.replace(/ Agent$/, "")}</span>
          <span className="block text-[11px] text-stone-500">{runLine(role, st)}</span>
        </span>
        <Chevron />
      </summary>
      <Details role={role} st={st} />
    </details>
  );
}

/** Leadership roles: larger, centred boxes on the chain of command. */
function ExecNode({ role, stats: st }: { role: AgentRole; stats: Stats }) {
  const initials = role.name.replace(/^AI /, "").split(/\s+/).filter((w) => /^[A-Z]/.test(w)).slice(0, 3).map((w) => w[0]).join("");
  return (
    <details className={`group rounded-2xl border border-l-4 border-stone-200 bg-white shadow-sm open:shadow-md dark:border-stone-800 dark:bg-stone-900 ${NODE_EDGE[role.status]}`}>
      <summary className="flex cursor-pointer list-none items-center gap-3 px-4 py-3 [&::-webkit-details-marker]:hidden">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-stone-900 text-xs font-semibold text-white dark:bg-stone-100 dark:text-stone-900">
          {initials}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold text-stone-900 dark:text-stone-50">{role.name}</span>
          <span className="flex items-center gap-1.5 text-xs text-stone-500">
            <Dot st={st} />
            {runLine(role, st)}
          </span>
        </span>
        <Chevron />
      </summary>
      <Details role={role} st={st} />
    </details>
  );
}
