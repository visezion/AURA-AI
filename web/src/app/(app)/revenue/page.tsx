import { and, desc, eq, gte, lte } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { Pill, rowCls, tableCls, tableWrap, td, th } from "@/components/cc";
import { Card, CardTitle, Empty, PageHeader, btnSecondary, formatDateTime, input } from "@/components/ui";
import { getDb } from "@/db";
import { conversions, organizations, products } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { revenueReport, type AttributionRow } from "@/server/revenue/attribution";
import { ManualForm } from "./ManualForm";
import { RetentionForm } from "./RetentionForm";

export const metadata: Metadata = { title: "Revenue Intelligence" };
export const dynamic = "force-dynamic";

function money(micros: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(micros / 1_000_000);
  } catch {
    return `${(micros / 1_000_000).toFixed(2)} ${currency}`;
  }
}
const values = (v: Record<string, number>) =>
  Object.keys(v).length === 0 ? "-" : Object.entries(v).map(([c, m]) => money(m, c)).join(" · ");

const day = (d: Date) => d.toISOString().slice(0, 10);
const validDay = (v: string | undefined) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : undefined);
const SOURCE_TONE = { api: "teal", landing: "sky", manual: "violet" } as const;

function AttributionTable({ title, rows, first }: { title: string; rows: AttributionRow[]; first: string }) {
  return (
    <Card>
      <CardTitle>{title}</CardTitle>
      {rows.length === 0 ? (
        <Empty>No conversions in this range.</Empty>
      ) : (
        <div className={tableWrap}>
          <table className={tableCls}>
            <thead>
              <tr>
                <th className={th}>{first}</th>
                <th className={th}>Conversions</th>
                <th className={th}>Net value</th>
              </tr>
            </thead>
            <tbody className={rowCls}>
              {rows.map((r) => (
                <tr key={r.label}>
                  <td className={td}>
                    {r.href ? (
                      <a href={r.href} className="font-medium underline" target="_blank" rel="noopener noreferrer">{r.label}</a>
                    ) : (
                      r.label
                    )}
                    {r.detail && <span className="block max-w-md truncate text-xs text-stone-500 dark:text-stone-400">{r.detail}</span>}
                  </td>
                  <td className={td}>{r.count}</td>
                  <td className={td}>{values(r.values)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

export default async function RevenuePage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const s = await requireSession();
  const sp = await searchParams;
  const db = await getDb();
  const o = s.organization.id;
  const toDay = validDay(sp.to) ?? day(new Date());
  const fromDay = validDay(sp.from) ?? day(new Date(Date.now() - 30 * 86_400_000));
  const productId = Number(sp.product) > 0 ? Number(sp.product) : undefined;
  const from = new Date(`${fromDay}T00:00:00Z`);
  const to = new Date(`${toDay}T23:59:59.999Z`);

  const productList = await db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, o)).orderBy(products.name);
  const report = await revenueReport(db, o, { productId, from, to });
  const where = [eq(conversions.organizationId, o), gte(conversions.occurredAt, from), lte(conversions.occurredAt, to)];
  if (productId) where.push(eq(conversions.productId, productId));
  const recent = await db.select().from(conversions).where(and(...where)).orderBy(desc(conversions.occurredAt)).limit(25);
  const nameOf = new Map(productList.map((p) => [p.id, p.name]));
  const isAdmin = hasRole(s.role, "admin");
  const isOwner = hasRole(s.role, "owner");
  const [orgRow] = await db.select({ retentionDays: organizations.retentionDays }).from(organizations).where(eq(organizations.id, o));
  const retentionDays = orgRow?.retentionDays ?? 400;
  const countOf = (kind: string) => report.totals.filter((t) => t.kind === kind).reduce((a, t) => a + t.count, 0);
  const currencies = [...new Set(report.totals.map((t) => t.currency))];

  return (
    <>
      <PageHeader
        title="Revenue Intelligence"
        subtitle="Real recorded conversions and revenue only; nothing is generated. Verified revenue comes from your own server. Attribution to AURA activity is last-touch and an estimate."
        action={
          <div className="flex gap-2">
            <Link href="/journey" className={btnSecondary}>Customer journey</Link>
            {isAdmin && <Link href="/settings/api-keys" className={btnSecondary}>API keys</Link>}
          </div>
        }
      />
      <div className="space-y-6">
        <Card>
          <form method="get" className="flex flex-wrap items-end gap-3">
            <div>
              <label htmlFor="f-from" className="mb-1 block text-sm font-medium">From</label>
              <input id="f-from" type="date" name="from" defaultValue={fromDay} className={input} />
            </div>
            <div>
              <label htmlFor="f-to" className="mb-1 block text-sm font-medium">To</label>
              <input id="f-to" type="date" name="to" defaultValue={toDay} className={input} />
            </div>
            <div>
              <label htmlFor="f-product" className="mb-1 block text-sm font-medium">Product</label>
              <select id="f-product" name="product" defaultValue={productId ?? ""} className={input}>
                <option value="">All products</option>
                {productList.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </div>
            <button type="submit" className={btnSecondary}>Apply</button>
          </form>
        </Card>

        {report.total === 0 && (
          <Card>
            <Empty>
              No conversions recorded in this range. Sign-ups on AURA landing pages are recorded automatically. To record
              purchases and other events, create an API key (Settings, API keys) and POST to /api/v1/conversions from your
              product (see docs/REVENUE_API.md), or add one by hand below.
            </Empty>
          </Card>
        )}

        {report.verification.length > 0 && (
          <Card>
            <CardTitle>Verified revenue versus attributed (estimated)</CardTitle>
            <div className={tableWrap}>
              <table className={tableCls}>
                <thead>
                  <tr>
                    {["Currency", "Verified revenue (your server, API key)", "of which signed (HMAC verified)", "Manual entries (not verified)", "Attributed to AURA activity (last-touch, estimated)"].map((h) => (
                      <th key={h} className={th}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className={rowCls}>
                  {report.verification.map((v) => (
                    <tr key={v.currency}>
                      <td className={td}>{v.currency}</td>
                      <td className={td}><Pill tone="green">Verified</Pill> {money(v.verifiedMicros, v.currency)}</td>
                      <td className={td}>{money(v.signedMicros, v.currency)}</td>
                      <td className={td}>{money(v.manualMicros, v.currency)}</td>
                      <td className={td}><Pill tone="amber">Estimated</Pill> {money(v.attributedMicros, v.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-2 text-xs text-stone-500 dark:text-stone-400">
              Verified means your product reported it with an API key (signed events were also checked against your signing secret). Attribution credits the last tracked link or UTM an event carried; it shows what
              AURA activity was present, not that it caused the sale. Downloads: {countOf("download")} · Trials: {countOf("trial")} · Activations: {countOf("activation")} · Cancellations: {countOf("cancellation")} · Renewals: {countOf("renewal")}.
            </p>
          </Card>
        )}

        {report.total > 0 && (
          <Card>
            <CardTitle>Totals by currency</CardTitle>
            <p className="mb-3 text-xs text-stone-500 dark:text-stone-400">Currencies are never converted. Refunds subtract.</p>
            {currencies.map((cur) => {
              const rows = report.totals.filter((t) => t.currency === cur);
              const net = rows.reduce((a, r) => a + r.valueMicros, 0);
              return (
                <div key={cur} className="mb-4">
                  <p className="mb-2 text-lg font-semibold">{cur}: {money(net, cur)} <span className="text-sm font-normal text-stone-500">net</span></p>
                  <div className={tableWrap}>
                    <table className={tableCls}>
                      <thead><tr><th className={th}>Kind</th><th className={th}>Events</th><th className={th}>Value</th></tr></thead>
                      <tbody className={rowCls}>
                        {rows.map((r) => (
                          <tr key={r.kind}><td className={td}>{r.kind}</td><td className={td}>{r.count}</td><td className={td}>{money(r.valueMicros, cur)}</td></tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })}
          </Card>
        )}

        {report.total > 0 && (
          <div className="grid gap-6 lg:grid-cols-2">
            <AttributionTable title="By channel" first="Channel" rows={report.byChannel} />
            <AttributionTable title="By campaign" first="Campaign" rows={report.byCampaign} />
            <AttributionTable title="By strategy" first="Strategy" rows={report.byStrategy} />
            <AttributionTable title="By UTM source" first="utm_source" rows={report.byUtmSource} />
            <AttributionTable title="By UTM medium" first="utm_medium" rows={report.byUtmMedium} />
            <AttributionTable title="By post" first="Post" rows={report.byPost} />
          </div>
        )}

        <Card>
          <CardTitle>Funnel (recorded numbers)</CardTitle>
          <p className="mb-3 text-xs text-stone-500 dark:text-stone-400">
            Link clicks are the all-time total on tracked links. Landing views and sign-ups are counted within the date range.
          </p>
          {report.funnel.length === 0 ? (
            <Empty>No products yet.</Empty>
          ) : (
            <div className={tableWrap}>
              <table className={tableCls}>
                <thead>
                  <tr>
                    {["Product", "Link clicks", "Landing views", "Sign-ups", "Conversions (by kind)"].map((h) => (
                      <th key={h} className={th}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className={rowCls}>
                  {report.funnel.map((f) => (
                    <tr key={f.productId}>
                      <td className={td}>{f.name}</td>
                      <td className={td}>{f.linkClicks}</td>
                      <td className={td}>{f.landingViews}</td>
                      <td className={td}>{f.signups}</td>
                      <td className={td}>
                        {Object.keys(f.byKind).length === 0 ? "-" : Object.entries(f.byKind).map(([k, n]) => `${k}: ${n}`).join(", ")}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card>
          <CardTitle>Recent conversions</CardTitle>
          {recent.length === 0 ? (
            <Empty>Nothing recorded in this range.</Empty>
          ) : (
            <div className={tableWrap}>
              <table className={tableCls}>
                <thead>
                  <tr>{["When", "Product", "Kind", "Value", "Source", "Attribution"].map((h) => <th key={h} className={th}>{h}</th>)}</tr>
                </thead>
                <tbody className={rowCls}>
                  {recent.map((c) => (
                    <tr key={c.id}>
                      <td className={td}>{formatDateTime(c.occurredAt)}</td>
                      <td className={td}>{nameOf.get(c.productId) ?? c.productId}</td>
                      <td className={td}>{c.kind}</td>
                      <td className={td}>{money(c.valueMicros, c.currency)}</td>
                      <td className={td}><Pill tone={SOURCE_TONE[c.source]}>{c.source}</Pill></td>
                      <td className={td}>{[c.channel, c.utmSource && `utm:${c.utmSource}`, c.trackedLinkCode && `link ${c.trackedLinkCode}`].filter(Boolean).join(" · ") || "Unattributed"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        {isAdmin && productList.length > 0 && (
          <Card>
            <CardTitle>Record a conversion by hand</CardTitle>
            <ManualForm products={productList} />
          </Card>
        )}
        <Card>
          <CardTitle>Data retention</CardTitle>
          <p className="mb-3 text-sm text-stone-600 dark:text-stone-300">
            Data kept for <strong>{retentionDays} days</strong>: conversions, traffic counters, research evidence and inbound mail older than that are deleted by the daily maintenance run.
          </p>
          {isOwner ? <RetentionForm days={retentionDays} /> : <p className="text-xs text-stone-500">Only an owner can change this.</p>}
        </Card>
        <p className="text-xs text-stone-500 dark:text-stone-400">
          Send events from your product with POST /api/v1/events (or /api/v1/conversions). Request format: docs/REVENUE_API.md and docs/SDK.md.
        </p>
      </div>
    </>
  );
}
