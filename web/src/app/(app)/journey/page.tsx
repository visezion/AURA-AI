import { eq } from "drizzle-orm";
import type { Metadata } from "next";
import { Callout, Pill, rowCls, tableCls, tableWrap, td, th, usd } from "@/components/cc";
import { Card, CardTitle, Empty, PageHeader, btnSecondary, input } from "@/components/ui";
import { getDb } from "@/db";
import { products } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { MIN_STAGE_SAMPLE, journeyReport } from "@/server/journey/funnel";

export const metadata: Metadata = { title: "Customer Journey Intelligence" };
export const dynamic = "force-dynamic";

const day = (d: Date) => d.toISOString().slice(0, 10);
const validDay = (v: string | undefined) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : undefined);
const pct = (x: number | null) => (x === null ? "-" : `${(x * 100).toFixed(1)}%`);

export default async function JourneyPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const s = await requireSession();
  const sp = await searchParams;
  const db = await getDb();
  const o = s.organization.id;
  const toDay = validDay(sp.to) ?? day(new Date());
  const fromDay = validDay(sp.from) ?? day(new Date(Date.now() - 30 * 86_400_000));
  const productList = await db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, o)).orderBy(products.name);
  const productId = productList.find((p) => p.id === Number(sp.product))?.id;
  const r = await journeyReport(db, o, { productId, from: new Date(`${fromDay}T00:00:00Z`), to: new Date(`${toDay}T23:59:59.999Z`) });
  const max = Math.max(1, ...r.stages.map((st) => st.count ?? 0));
  const label = (k: string) => r.stages.find((st) => st.key === k)?.label ?? k;

  return (
    <>
      <PageHeader
        title="Customer Journey Intelligence"
        subtitle="Counts per stage from recorded data only. Rates appear only when both stages are measured and the earlier one has at least 20. Attribution is last-touch and never proves causation."
      />
      <div className="space-y-6">
        <Card>
          <form method="get" className="flex flex-wrap items-end gap-3">
            <div>
              <label htmlFor="j-from" className="mb-1 block text-sm font-medium">From</label>
              <input id="j-from" type="date" name="from" defaultValue={fromDay} className={input} />
            </div>
            <div>
              <label htmlFor="j-to" className="mb-1 block text-sm font-medium">To</label>
              <input id="j-to" type="date" name="to" defaultValue={toDay} className={input} />
            </div>
            <div>
              <label htmlFor="j-product" className="mb-1 block text-sm font-medium">Product</label>
              <select id="j-product" name="product" defaultValue={productId ?? ""} className={input}>
                <option value="">All products</option>
                {productList.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </div>
            <button type="submit" className={btnSecondary}>Apply</button>
          </form>
        </Card>

        <Card>
          <CardTitle>Journey stages</CardTitle>
          <ol className="space-y-3">
            {r.stages.map((st, i) => {
              const t = r.transitions[i - 1];
              return (
                <li key={st.key}>
                  {i > 0 && t && (
                    <p className="mb-1 pl-2 text-xs text-stone-500 dark:text-stone-400">
                      {t.rate !== null ? <>Pass-through from {label(t.from)}: <strong>{pct(t.rate)}</strong>{t.rate > 1 && " (above 100%: the stages count different sources)"}</> : <>Rate: {t.note}</>}
                    </p>
                  )}
                  <div className="rounded-lg border border-stone-200 p-3 dark:border-stone-800">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <p className="font-medium">{i + 1}. {st.label}</p>
                      <p className="text-lg font-semibold">{st.count === null ? <span className="text-sm font-normal text-stone-500">no data source</span> : st.count.toLocaleString("en-US")} <span className="text-xs font-normal text-stone-500">{st.unit}</span></p>
                    </div>
                    <div className="mt-2 h-2 rounded bg-stone-100 dark:bg-stone-800" aria-hidden>
                      <div className="h-2 rounded bg-teal-600" style={{ width: `${st.count === null ? 0 : Math.max(1, Math.round((st.count / max) * 100))}%` }} />
                    </div>
                    <p className="mt-1 text-xs text-stone-500 dark:text-stone-400">{st.detail}</p>
                  </div>
                </li>
              );
            })}
          </ol>
        </Card>

        {r.biggestDrop ? (
          <Callout tone="amber" title={`Biggest drop-off: ${label(r.biggestDrop.from)} to ${label(r.biggestDrop.to)} (${pct(r.biggestDrop.rate)} pass through)`}>
            {r.biggestDrop.recommendation}
          </Callout>
        ) : (
          <Card>
            <p className="text-sm text-stone-600 dark:text-stone-300">No drop-off analysis yet: it needs two measured consecutive stages with at least {MIN_STAGE_SAMPLE} in the earlier one. This is not a problem, only missing data.</p>
          </Card>
        )}

        <Card>
          <CardTitle>Retention</CardTitle>
          <p className="text-sm">
            {r.retention.renewals} renewals, {r.retention.cancellations} cancellations
            {r.retention.renewalShare && <> · renewal share {pct(r.retention.renewalShare.rate)} (95% interval {pct(r.retention.renewalShare.low)} to {pct(r.retention.renewalShare.high)})</>}
          </p>
          <p className="mt-1 text-xs text-stone-500">{r.retention.note}</p>
        </Card>

        <Card>
          <CardTitle>Customer acquisition cost</CardTitle>
          <p className="text-lg font-semibold">
            {r.cac.cacMicros === null ? "Not available: no new paying customers in this range" : `${usd(r.cac.cacMicros)} per new paying customer`}{" "}
            <Pill tone="amber">operating cost only</Pill>
          </p>
          <p className="mt-1 text-sm text-stone-600 dark:text-stone-300">
            AURA operating cost {usd(r.cac.operatingCostMicros)} (AI usage) + paid spend {usd(r.cac.paidSpendMicros)}, divided by {r.cac.newPayingCustomers} new paying customer event(s).
          </p>
          <p className="mt-1 text-xs text-stone-500">{r.cac.note}</p>
        </Card>

        <Card>
          <CardTitle>Traffic sources (last-touch)</CardTitle>
          {r.sources.length === 0 ? (
            <Empty>No visits or conversions with a source in this range.</Empty>
          ) : (
            <div className={tableWrap}>
              <table className={tableCls}>
                <thead><tr>{["Source", "Medium", "Visits", "Sign-ups", "Paying"].map((h) => <th key={h} className={th}>{h}</th>)}</tr></thead>
                <tbody className={rowCls}>
                  {r.sources.map((x) => (
                    <tr key={`${x.source}|${x.medium}`}><td className={td}>{x.source}</td><td className={td}>{x.medium || "-"}</td><td className={td}>{x.visits}</td><td className={td}>{x.signups}</td><td className={td}>{x.paying}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card>
          <CardTitle>Campaign effectiveness (campaign to posts to clicks to conversions)</CardTitle>
          {r.campaigns.length === 0 ? (
            <Empty>No campaigns.</Empty>
          ) : (
            <div className={tableWrap}>
              <table className={tableCls}>
                <thead><tr>{["Campaign", "Published posts", "Clicks (all time)", "Sign-ups", "Paying"].map((h) => <th key={h} className={th}>{h}</th>)}</tr></thead>
                <tbody className={rowCls}>
                  {r.campaigns.map((c) => (
                    <tr key={c.id}><td className={td}>{c.name}</td><td className={td}>{c.posts}</td><td className={td}>{c.clicksAllTime}</td><td className={td}>{c.signups}</td><td className={td}>{c.paying}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card>
          <CardTitle>Landing page performance</CardTitle>
          {r.landing.length === 0 ? (
            <Empty>No visits recorded on landing pages in this range.</Empty>
          ) : (
            <div className={tableWrap}>
              <table className={tableCls}>
                <thead><tr>{["Page", "Variant", "Visits", "Sign-ups", "Conversion rate (Wilson 95%)"].map((h) => <th key={h} className={th}>{h}</th>)}</tr></thead>
                <tbody className={rowCls}>
                  {r.landing.map((p) => (
                    <tr key={p.pageId}>
                      <td className={td}>{p.title}<span className="block text-xs text-stone-500">/{p.slug}</span></td>
                      <td className={td}>{p.variantKey || "control"}</td>
                      <td className={td}>{p.visits}</td>
                      <td className={td}>{p.signups}</td>
                      <td className={td}>{p.rate === null ? "-" : `${pct(p.rate)} (${pct(p.low)} to ${pct(p.high)})`}{p.visits < MIN_STAGE_SAMPLE && <span className="block text-xs text-stone-500">few visits: wide uncertainty</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </>
  );
}
