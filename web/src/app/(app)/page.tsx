import { and, asc, desc, eq, gte, inArray, notInArray, sql } from "drizzle-orm";
import { Check } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { runCycleNow } from "@/app/(app)/control/actions";
import { SubmitButton } from "@/components/client";
import { AGENT_NAMES, Callout, ChannelTag, Pill, StatePill, timeAgo, usd } from "@/components/cc";
import { ControlBar } from "@/components/ControlBar";
import { Card, CardTitle, Empty, PageHeader, btnSecondary, formatDateTime } from "@/components/ui";
import { getDb } from "@/db";
import {
  CYCLE_STAGES,
  actions,
  agentRuns,
  aiModels,
  aiProviders,
  cycles,
  dailyStats,
  findings,
  jobs,
  leads,
  listingTargets,
  type Organization,
  opportunities,
  posts,
  products,
  strategies,
} from "@/db/schema";
import { aiSpend } from "@/server/ai/gateway";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";

export const metadata: Metadata = { title: "Command center" };
export const dynamic = "force-dynamic";

function Stepper({ stage }: { stage: string }) {
  const at = CYCLE_STAGES.indexOf(stage as (typeof CYCLE_STAGES)[number]);
  return (
    <ol className="mt-2 flex flex-wrap gap-1.5" aria-label={`Cycle stage: ${stage}`}>
      {CYCLE_STAGES.map((s, i) => {
        const done = i < at;
        const current = i === at;
        return (
          <li
            key={s}
            aria-current={current ? "step" : undefined}
            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium capitalize ${
              current
                ? "bg-teal-700 text-white"
                : done
                  ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300"
                  : "bg-stone-100 text-stone-500 dark:bg-stone-800 dark:text-stone-400"
            }`}
          >
            {done && <Check className="size-3" aria-hidden />}
            {s}
          </li>
        );
      })}
    </ol>
  );
}

function Stat({ label, value, note }: { label: string; value: number | null; note: string }) {
  return (
    <div className="rounded-lg border border-stone-200 p-3 dark:border-stone-800">
      <p className="text-xs text-stone-500 dark:text-stone-400">{label}</p>
      {value === null ? (
        <>
          <p className="mt-1 text-xl font-semibold text-stone-400">—</p>
          <p className="text-xs text-stone-500 dark:text-stone-400">not measured yet</p>
        </>
      ) : (
        <>
          <p className="mt-1 text-xl font-semibold text-stone-900 dark:text-stone-50">{value}</p>
          <p className="text-xs text-stone-500 dark:text-stone-400">{note}</p>
        </>
      )}
    </div>
  );
}


const AUTONOMY_LABELS = ["", "Research only", "Prepare campaigns", "Execute within policy", "Run experiments", "Autonomous growth"];

async function GrowthCenter({ org, pendingApprovals }: { org: Organization; pendingApprovals: number }) {
  const db = await getDb();
  const o = org.id;
  const weekAgo = new Date(Date.now() - 7 * 86_400_000);
  const twoWeeksAgo = new Date(Date.now() - 14 * 86_400_000);
  const [findingCounts, topOpps, stratCounts, changes, [readyListings], [communityNew], spend, [oppCount]] = await Promise.all([
    db
      .select({ claim: findings.claimType, n: sql<number>`count(*)::int` })
      .from(findings)
      .where(and(eq(findings.organizationId, o), gte(findings.createdAt, weekAgo)))
      .groupBy(findings.claimType),
    db
      .select({ id: opportunities.id, title: opportunities.title, score: opportunities.score, status: opportunities.status })
      .from(opportunities)
      .where(and(eq(opportunities.organizationId, o), notInArray(opportunities.status, ["dismissed", "done"])))
      .orderBy(desc(opportunities.score))
      .limit(3),
    db
      .select({ status: strategies.status, n: sql<number>`count(*)::int` })
      .from(strategies)
      .where(and(eq(strategies.organizationId, o), inArray(strategies.status, ["draft", "active"])))
      .groupBy(strategies.status),
    db
      .select({ id: findings.id, title: findings.title, createdAt: findings.createdAt })
      .from(findings)
      .where(and(eq(findings.organizationId, o), eq(findings.category, "competitor_change"), gte(findings.createdAt, twoWeeksAgo)))
      .orderBy(desc(findings.createdAt))
      .limit(4),
    db.select({ n: sql<number>`count(*)::int` }).from(listingTargets).where(and(eq(listingTargets.organizationId, o), eq(listingTargets.status, "ready"))),
    db.select({ n: sql<number>`count(*)::int` }).from(findings).where(and(eq(findings.organizationId, o), eq(findings.category, "community"), eq(findings.status, "new"))),
    aiSpend(db, o),
    db.select({ n: sql<number>`count(*)::int` }).from(opportunities).where(eq(opportunities.organizationId, o)),
  ]);
  const claim = (c: string) => findingCounts.find((f) => f.claim === c)?.n ?? 0;
  const totalFindings = findingCounts.reduce((s, f) => s + f.n, 0);
  const strat = (st: string) => stratCounts.find((x) => x.status === st)?.n ?? 0;
  const hasOpps = (oppCount?.n ?? 0) > 0;
  const waiting = pendingApprovals + (readyListings?.n ?? 0) + (communityNew?.n ?? 0);
  const budgetLine = (label: string, spent: number, budget: number) => (
    <p>
      {label}: <span className="font-medium">{usd(spent)}</span>
      <span className="text-stone-500"> {budget > 0 ? `of ${usd(budget)}` : "· no paid AI budget set"}</span>
    </p>
  );

  return (
    <section aria-labelledby="gcc" className="mb-8">
      <h2 id="gcc" className="mb-3 text-sm font-semibold uppercase tracking-wide text-stone-500 dark:text-stone-400">Growth command center</h2>
      <div className="grid gap-5 lg:grid-cols-3">
        <Card>
          <CardTitle action={<Link href="/market" className="text-xs text-teal-700 underline dark:text-teal-400">Market Radar</Link>}>New findings this week</CardTitle>
          {totalFindings === 0 ? (
            <Empty>No findings yet. Run market research from <Link href="/market" className="underline">Market Radar</Link>.</Empty>
          ) : (
            <>
              <p className="text-3xl font-semibold text-stone-900 dark:text-stone-50">{totalFindings}</p>
              <p className="mt-1 text-sm text-stone-600 dark:text-stone-400">
                {claim("fact")} fact · {claim("inference")} inference · {claim("hypothesis")} hypothesis
              </p>
            </>
          )}
        </Card>

        <Card className="lg:col-span-2">
          <CardTitle action={<Link href="/opportunities" className="text-xs text-teal-700 underline dark:text-teal-400">All opportunities</Link>}>Top opportunities</CardTitle>
          {topOpps.length === 0 ? (
            <Empty>
              {hasOpps ? "Every opportunity is done or dismissed." : <>No opportunities scored yet. Collect findings in <Link href="/market" className="underline">Market Radar</Link>, then score them in <Link href="/opportunities" className="underline">Opportunity Center</Link>.</>}
            </Empty>
          ) : (
            <ol className="divide-y divide-stone-100 dark:divide-stone-800">
              {topOpps.map((p) => (
                <li key={p.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                  <Link href="/opportunities" className="font-medium hover:underline">{p.title}</Link>
                  <span className="shrink-0 text-xs text-stone-500">{p.status} · score {p.score}</span>
                </li>
              ))}
            </ol>
          )}
        </Card>

        <Card>
          <CardTitle action={<Link href="/strategy" className="text-xs text-teal-700 underline dark:text-teal-400">Strategy Studio</Link>}>Strategies</CardTitle>
          {strat("active") + strat("draft") === 0 ? (
            <Empty>No strategy yet. Pick an opportunity and draft one in <Link href="/strategy" className="underline">Strategy Studio</Link>.</Empty>
          ) : (
            <p className="text-sm text-stone-700 dark:text-stone-300">
              <span className="text-3xl font-semibold text-stone-900 dark:text-stone-50">{strat("active")}</span> active ·{" "}
              <span className="font-semibold">{strat("draft")}</span> draft
            </p>
          )}
        </Card>

        <Card>
          <CardTitle action={<Link href="/competitors" className="text-xs text-teal-700 underline dark:text-teal-400">Competitor Radar</Link>}>Competitor changes (14 days)</CardTitle>
          {changes.length === 0 ? (
            <Empty>No changes detected. Add competitors and run a check in <Link href="/competitors" className="underline">Competitor Radar</Link>.</Empty>
          ) : (
            <ul className="space-y-1.5 text-sm">
              {changes.map((c) => (
                <li key={c.id}>
                  <Link href={`/knowledge/finding/${c.id}`} className="hover:underline">{c.title}</Link>
                  <span className="text-stone-500"> · {timeAgo(c.createdAt)}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card>
          <CardTitle action={waiting > 0 ? <Pill tone="amber">{waiting} waiting</Pill> : undefined}>Waiting for a person</CardTitle>
          {waiting === 0 ? (
            <Empty>Nothing is waiting.</Empty>
          ) : (
            <ul className="space-y-1.5 text-sm">
              {pendingApprovals > 0 && <li><Link href="/approvals" className="hover:underline">{pendingApprovals} {pendingApprovals === 1 ? "approval" : "approvals"}</Link></li>}
              {(readyListings?.n ?? 0) > 0 && <li><Link href="/growth" className="hover:underline">{readyListings.n} directory {readyListings.n === 1 ? "listing" : "listings"} ready to submit</Link></li>}
              {(communityNew?.n ?? 0) > 0 && <li><Link href="/growth" className="hover:underline">{communityNew.n} community {communityNew.n === 1 ? "suggestion" : "suggestions"} to review</Link></li>}
            </ul>
          )}
        </Card>

        <Card className="lg:col-span-3">
          <CardTitle action={<Link href="/costs" className="text-xs text-teal-700 underline dark:text-teal-400">Costs</Link>}>Autonomy and AI spend</CardTitle>
          <div className="grid gap-4 text-sm md:grid-cols-3">
            <p>
              Autonomy: <span className="font-medium">level {org.autonomyLevel} · {AUTONOMY_LABELS[org.autonomyLevel] ?? "Custom"}</span>{" "}
              <Link href="/settings/organization" className="text-xs text-teal-700 underline dark:text-teal-400">change</Link>
            </p>
            <p>
              Growth mode: <span className="font-medium">{org.zeroBudget ? "Zero budget (free and organic first)" : "Budget allowed"}</span>
            </p>
            <div className="space-y-0.5">
              {budgetLine("AI today", spend.todayMicros, org.aiDailyBudgetMicros)}
              {budgetLine("AI this month", spend.monthMicros, org.aiMonthlyBudgetMicros)}
            </div>
          </div>
        </Card>
      </div>
    </section>
  );
}

export default async function HomePage() {
  const { organization: org, role } = await requireSession();
  const canEdit = hasRole(role, "editor");
  const db = await getDb();
  const o = org.id;
  const now = new Date();
  const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
  const weekDay = weekAgo.toISOString().slice(0, 10);

  const [
    productList,
    runningCycles,
    runningJobs,
    [approvalCount],
    topApprovals,
    manualPosts,
    failedPosts,
    recentRuns,
    nextPosts,
    nextJobs,
    postCounts,
    stats,
    [leadCounts],
    models,
  ] = await Promise.all([
    db.select().from(products).where(eq(products.organizationId, o)).orderBy(products.name),
    db
      .select({ cycle: cycles, productName: products.name })
      .from(cycles)
      .innerJoin(products, eq(products.id, cycles.productId))
      .where(and(eq(cycles.organizationId, o), eq(cycles.status, "running")))
      .orderBy(desc(cycles.startedAt)),
    db.select().from(jobs).where(and(eq(jobs.organizationId, o), eq(jobs.status, "running"))).orderBy(desc(jobs.updatedAt)).limit(10),
    db.select({ n: sql<number>`count(*)::int` }).from(actions).where(and(eq(actions.organizationId, o), eq(actions.status, "needs_approval"))),
    db
      .select({ action: actions, productName: products.name })
      .from(actions)
      .leftJoin(products, eq(products.id, actions.productId))
      .where(and(eq(actions.organizationId, o), eq(actions.status, "needs_approval")))
      .orderBy(desc(actions.createdAt))
      .limit(5),
    db
      .select({ post: posts, productName: products.name })
      .from(posts)
      .innerJoin(products, eq(products.id, posts.productId))
      .where(and(eq(posts.organizationId, o), eq(posts.status, "manual")))
      .orderBy(asc(posts.scheduledAt))
      .limit(5),
    db
      .select({ post: posts, productName: products.name })
      .from(posts)
      .innerJoin(products, eq(products.id, posts.productId))
      .where(and(eq(posts.organizationId, o), eq(posts.status, "failed")))
      .orderBy(desc(posts.createdAt))
      .limit(5),
    db
      .select({ run: agentRuns, productName: products.name })
      .from(agentRuns)
      .leftJoin(products, eq(products.id, agentRuns.productId))
      .where(eq(agentRuns.organizationId, o))
      .orderBy(desc(agentRuns.startedAt))
      .limit(10),
    db
      .select({ post: posts, productName: products.name })
      .from(posts)
      .innerJoin(products, eq(products.id, posts.productId))
      .where(and(eq(posts.organizationId, o), eq(posts.status, "scheduled")))
      .orderBy(asc(posts.scheduledAt))
      .limit(5),
    db
      .select()
      .from(jobs)
      .where(and(eq(jobs.organizationId, o), eq(jobs.status, "queued")))
      .orderBy(asc(jobs.runAt))
      .limit(5),
    db
      .select({ status: posts.status, n: sql<number>`count(*)::int` })
      .from(posts)
      .where(and(eq(posts.organizationId, o), inArray(posts.status, ["published", "simulated"]), gte(posts.publishedAt, weekAgo)))
      .groupBy(posts.status),
    db
      .select({ metric: dailyStats.metric, total: sql<number>`sum(${dailyStats.value})::int` })
      .from(dailyStats)
      .where(and(eq(dailyStats.organizationId, o), gte(dailyStats.day, weekDay)))
      .groupBy(dailyStats.metric),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(leads)
      .where(and(eq(leads.organizationId, o), gte(leads.createdAt, weekAgo), inArray(leads.status, ["qualified", "contacted", "replied", "converted"]))),
    db
      .select({ id: aiModels.id })
      .from(aiModels)
      .innerJoin(aiProviders, eq(aiProviders.id, aiModels.providerId))
      .where(and(eq(aiModels.organizationId, o), eq(aiModels.enabled, true), eq(aiProviders.enabled, true)))
      .limit(1),
  ]);

  const real = postCounts.find((p) => p.status === "published")?.n ?? 0;
  const simulated = postCounts.find((p) => p.status === "simulated")?.n ?? 0;
  const stat = (m: string) => stats.find((s) => s.metric === m)?.total ?? null;
  const pendingApprovals = approvalCount?.n ?? 0;
  const needsYou = pendingApprovals + manualPosts.length + failedPosts.length;
  const productName = new Map(productList.map((p) => [p.id, p.name]));

  return (
    <>
      <PageHeader title="Command center" subtitle={`What Aura is doing for ${org.name}, what needs you, and what comes next.`} />
      <ControlBar />

      {models.length === 0 && (
        <Callout title="No AI model is configured">
          Aura is using simple templates instead of AI. <Link className="font-medium underline" href="/settings/ai">Set up an AI model</Link> to get researched, tailored work.
        </Callout>
      )}
      {org.mode === "safe_test" && (
        <Callout tone="violet" title="Safe test mode: nothing is published">
          Aura runs the whole workflow, but no post, email or message leaves the system. Anything shown as simulated was not sent to anyone.
        </Callout>
      )}

      <GrowthCenter org={org} pendingApprovals={pendingApprovals} />

      <div className="grid gap-5 lg:grid-cols-2">
        <Card>
          <CardTitle>What Aura is doing now</CardTitle>
          {runningCycles.length === 0 && runningJobs.length === 0 ? (
            <Empty>{org.paused ? "Aura is paused, so nothing is running." : "Nothing is running right now."}</Empty>
          ) : (
            <div className="space-y-4">
              {runningCycles.map(({ cycle, productName: name }) => (
                <div key={cycle.id}>
                  <p className="text-sm font-medium text-stone-900 dark:text-stone-100">
                    Marketing cycle for {name} <span className="font-normal text-stone-500">· started {timeAgo(cycle.startedAt)}</span>
                  </p>
                  <Stepper stage={cycle.stage} />
                </div>
              ))}
              {runningJobs.length > 0 && (
                <ul className="divide-y divide-stone-100 text-sm dark:divide-stone-800">
                  {runningJobs.map((j) => (
                    <li key={j.id} className="flex items-center justify-between gap-2 py-1.5">
                      <code className="text-xs">{j.kind}</code>
                      <span className="text-xs text-stone-500">started {timeAgo(j.updatedAt)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </Card>

        <Card>
          <CardTitle action={needsYou > 0 ? <Pill tone="amber">{needsYou} waiting</Pill> : undefined}>Needs you</CardTitle>
          {needsYou === 0 ? (
            <Empty>Nothing is waiting for you.</Empty>
          ) : (
            <div className="space-y-4 text-sm">
              {pendingApprovals > 0 && (
                <div>
                  <p className="mb-1 font-medium">
                    {pendingApprovals} {pendingApprovals === 1 ? "action needs" : "actions need"} approval{" "}
                    <Link href="/approvals" className="text-teal-700 underline dark:text-teal-400">Review all</Link>
                  </p>
                  <ul className="space-y-1">
                    {topApprovals.map(({ action, productName: name }) => (
                      <li key={action.id}>
                        <Link href="/approvals" className="hover:underline">{action.title}</Link>
                        <span className="text-stone-500"> · {action.type}{name ? ` · ${name}` : ""}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {manualPosts.length > 0 && (
                <div>
                  <p className="mb-1 font-medium">Post these by hand</p>
                  <ul className="space-y-1">
                    {manualPosts.map(({ post, productName: name }) => (
                      <li key={post.id}>
                        <ChannelTag channel={post.channel} /> <Link href="/content" className="hover:underline">{post.body.slice(0, 80)}{post.body.length > 80 ? "…" : ""}</Link>
                        <span className="text-stone-500"> · {name}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {failedPosts.length > 0 && (
                <div>
                  <p className="mb-1 font-medium text-red-700 dark:text-red-400">Failed posts</p>
                  <ul className="space-y-1">
                    {failedPosts.map(({ post, productName: name }) => (
                      <li key={post.id}>
                        <ChannelTag channel={post.channel} /> {name}: <span className="text-stone-600 dark:text-stone-400">{post.lastError ?? "no error recorded"}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </Card>

        <Card>
          <CardTitle action={<Link href="/agents" className="text-xs text-teal-700 underline dark:text-teal-400">All runs</Link>}>Recently done</CardTitle>
          {recentRuns.length === 0 ? (
            <Empty>No agent has run yet. Use “Run a cycle now” below to start.</Empty>
          ) : (
            <ul className="divide-y divide-stone-100 dark:divide-stone-800">
              {recentRuns.map(({ run, productName: name }) => (
                <li key={run.id} className="py-2 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link href={`/agents/runs/${run.id}`} className="font-medium hover:underline">{AGENT_NAMES[run.agent] ?? run.agent}</Link>
                    <StatePill status={run.status} />
                    {name && <span className="text-xs text-stone-500">{name}</span>}
                    <span className="ml-auto text-xs text-stone-500">{timeAgo(run.startedAt)} · {run.usedAi ? usd(run.costMicros) : "no AI cost"}</span>
                  </div>
                  <p className="mt-0.5 text-stone-600 dark:text-stone-400">{run.summary || run.task}</p>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card>
          <CardTitle>Next up</CardTitle>
          {nextPosts.length === 0 && nextJobs.length === 0 ? (
            <Empty>Nothing is scheduled.</Empty>
          ) : (
            <div className="space-y-4 text-sm">
              {nextPosts.length > 0 && (
                <div>
                  <p className="mb-1 font-medium">Scheduled posts</p>
                  <ul className="space-y-1">
                    {nextPosts.map(({ post, productName: name }) => (
                      <li key={post.id}>
                        <ChannelTag channel={post.channel} /> {formatDateTime(post.scheduledAt)} <span className="text-stone-500">· {name}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {nextJobs.length > 0 && (
                <div>
                  <p className="mb-1 font-medium">Queued jobs</p>
                  <ul className="space-y-1">
                    {nextJobs.map((j) => (
                      <li key={j.id}>
                        <code className="text-xs">{j.kind}</code> <span className="text-stone-500">· runs {timeAgo(j.runAt)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </Card>

        <Card className="lg:col-span-2">
          <CardTitle>Results (last 7 days)</CardTitle>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
            <Stat label="Posts published (real)" value={real} note="from the posts table" />
            <Stat label="Posts simulated" value={simulated} note="not sent to anyone" />
            <Stat label="Landing views" value={stat("landing_views")} note="first-party counter" />
            <Stat label="Link clicks" value={stat("link_clicks")} note="tracked links" />
            <Stat label="Sign-ups" value={stat("signups")} note="landing form" />
          </div>
          <div className="mt-3 max-w-xs">
            <Stat label="Leads qualified" value={leadCounts?.n ? leadCounts.n : null} note="new leads scored qualified or further" />
          </div>
        </Card>

        <Card className="lg:col-span-2">
          <CardTitle>Products</CardTitle>
          {productList.length === 0 ? (
            <Empty>
              No products yet. <Link href="/products" className="underline">Add one</Link> so Aura has something to market.
            </Empty>
          ) : (
            <ul className="divide-y divide-stone-100 dark:divide-stone-800">
              {productList.map((p) => (
                <li key={p.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <div>
                    <Link href={`/products/${p.id}`} className="font-medium hover:underline">{productName.get(p.id)}</Link>{" "}
                    <Pill tone={p.autonomous ? "green" : "grey"}>{p.autonomous ? `Autonomy on · every ${p.cycleDays}d` : "Autonomy off"}</Pill>
                  </div>
                  {canEdit && (
                    <form action={runCycleNow.bind(null, p.id)}>
                      <SubmitButton className={btnSecondary} pendingText="Queuing…">Run a cycle now</SubmitButton>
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
