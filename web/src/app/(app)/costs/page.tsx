import { and, desc, eq, gte, sql } from "drizzle-orm";
import type { Metadata } from "next";
import { AGENT_NAMES, Callout, StatePill, td, th, tableCls, tableWrap, rowCls, timeAgo, usd } from "@/components/cc";
import { Card, CardTitle, Empty, PageHeader } from "@/components/ui";
import { getDb } from "@/db";
import { aiUsage, products } from "@/db/schema";
import { aiSpend } from "@/server/ai/gateway";
import { requireSession } from "@/server/auth";

export const metadata: Metadata = { title: "Costs" };
export const dynamic = "force-dynamic";

type Group = { name: string; calls: number; blocked: number; tokens: number; cost: number };

function UsageTable({ title, rows }: { title: string; rows: Group[] }) {
  return (
    <Card>
      <CardTitle>{title}</CardTitle>
      {rows.length === 0 ? (
        <Empty>No AI calls this month.</Empty>
      ) : (
        <div className={tableWrap}>
          <table className={tableCls}>
            <caption className="sr-only">{title}</caption>
            <thead>
              <tr>
                <th scope="col" className={th}>Name</th>
                <th scope="col" className={th}>Calls</th>
                <th scope="col" className={th}>Blocked</th>
                <th scope="col" className={th}>Tokens</th>
                <th scope="col" className={th}>Cost</th>
              </tr>
            </thead>
            <tbody className={rowCls}>
              {rows.map((r) => (
                <tr key={r.name}>
                  <th scope="row" className={`${td} font-medium`}>{r.name}</th>
                  <td className={td}>{r.calls}</td>
                  <td className={td}>{r.blocked}</td>
                  <td className={td}>{r.tokens.toLocaleString("en-US")}</td>
                  <td className={td}>{usd(r.cost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function Budget({ label, spent, budget }: { label: string; spent: number; budget: number }) {
  const pct = budget > 0 ? Math.min(100, Math.round((spent / budget) * 100)) : null;
  return (
    <div>
      <p className="text-xs text-stone-500">{label}</p>
      <p className="text-xl font-semibold">{usd(spent)}</p>
      {budget > 0 ? (
        <>
          <progress className="mt-1 h-2 w-full" max={100} value={pct ?? 0} aria-label={`${label} budget used`} />
          <p className="text-xs text-stone-500">{pct}% of {usd(budget)} budget</p>
        </>
      ) : (
        <p className="text-xs text-stone-500">Budget is $0: only free providers may be used.</p>
      )}
    </div>
  );
}

export default async function CostsPage() {
  const { organization: org } = await requireSession();
  const db = await getDb();
  const o = org.id;
  const monthStart = new Date();
  monthStart.setUTCDate(1);
  monthStart.setUTCHours(0, 0, 0, 0);

  const grouped = async <K extends ReturnType<typeof sql>>(key: K) =>
    db
      .select({
        name: sql<string>`${key}`,
        calls: sql<number>`count(*) filter (where ${aiUsage.status} <> 'blocked')::int`,
        blocked: sql<number>`count(*) filter (where ${aiUsage.status} = 'blocked')::int`,
        tokens: sql<number>`coalesce(sum(${aiUsage.inputTokens} + ${aiUsage.outputTokens}), 0)::float8`,
        cost: sql<number>`coalesce(sum(${aiUsage.costMicros}) filter (where ${aiUsage.status} <> 'blocked'), 0)::float8`,
      })
      .from(aiUsage)
      .where(and(eq(aiUsage.organizationId, o), gte(aiUsage.createdAt, monthStart)))
      .groupBy(key)
      .orderBy(sql`5 desc`);

  const [spend, byAgent, byProduct, byModel, recent, productList] = await Promise.all([
    aiSpend(db, o),
    grouped(sql`${aiUsage.agent}`),
    grouped(sql`coalesce(${aiUsage.productId}::text, 'none')`),
    grouped(sql`${aiUsage.providerKind} || ' / ' || ${aiUsage.model}`),
    db.select().from(aiUsage).where(eq(aiUsage.organizationId, o)).orderBy(desc(aiUsage.createdAt)).limit(50),
    db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, o)),
  ]);
  const pname = new Map(productList.map((p) => [String(p.id), p.name]));

  return (
    <>
      <PageHeader title="Costs" subtitle="What AI calls cost, what was refused, and how much budget is left. Monthly tables cover the current calendar month (UTC)." />
      {org.aiDailyBudgetMicros === 0 && org.aiMonthlyBudgetMicros === 0 && (
        <Callout title="No AI budget is set">Only providers marked free can be used. Paid calls are blocked until you set a budget in settings.</Callout>
      )}
      <Card className="mb-6">
        <CardTitle>Spend against budget</CardTitle>
        <div className="grid gap-6 sm:grid-cols-2">
          <Budget label="Today" spent={spend.todayMicros} budget={org.aiDailyBudgetMicros} />
          <Budget label="This month" spent={spend.monthMicros} budget={org.aiMonthlyBudgetMicros} />
        </div>
        <p className="mt-3 text-xs text-stone-500">Includes budget reserved for calls in flight. Blocked calls cost nothing.</p>
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <UsageTable title="By agent" rows={byAgent.map((r) => ({ ...r, name: AGENT_NAMES[r.name] ?? r.name }))} />
        <UsageTable title="By product" rows={byProduct.map((r) => ({ ...r, name: r.name === "none" ? "No product" : (pname.get(r.name) ?? `Product ${r.name}`) }))} />
        <div className="lg:col-span-2">
          <UsageTable title="By provider and model" rows={byModel.map((r) => ({ ...r, name: r.name.trim() === "/" ? "unknown" : r.name }))} />
        </div>
      </div>

      <Card className="mt-6">
        <CardTitle>Last 50 AI calls</CardTitle>
        {recent.length === 0 ? (
          <Empty>No AI calls recorded.</Empty>
        ) : (
          <div className={tableWrap}>
            <table className={tableCls}>
              <caption className="sr-only">Most recent AI usage records</caption>
              <thead>
                <tr>
                  <th scope="col" className={th}>When</th>
                  <th scope="col" className={th}>Agent</th>
                  <th scope="col" className={th}>Model</th>
                  <th scope="col" className={th}>Status</th>
                  <th scope="col" className={th}>Tokens in/out</th>
                  <th scope="col" className={th}>Cost</th>
                  <th scope="col" className={th}>Reason / purpose</th>
                </tr>
              </thead>
              <tbody className={rowCls}>
                {recent.map((u) => (
                  <tr key={u.id}>
                    <td className={`${td} whitespace-nowrap`}>{timeAgo(u.createdAt)}</td>
                    <td className={td}>{AGENT_NAMES[u.agent] ?? u.agent}</td>
                    <td className={td}>{u.model || "—"}</td>
                    <td className={td}><StatePill status={u.status} /></td>
                    <td className={td}>{u.inputTokens}/{u.outputTokens}</td>
                    <td className={td}>{usd(u.costMicros)}</td>
                    <td className={td}>{u.error ? <span className="text-red-700 dark:text-red-400">{u.error}</span> : u.purpose}</td>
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
