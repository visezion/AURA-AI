import { and, desc, eq, gte, sql } from "drizzle-orm";
import type { Metadata } from "next";
import { CHANNEL_NAMES, Pill, StatePill, td, th, tableCls, tableWrap, rowCls } from "@/components/cc";
import { Card, CardTitle, Empty, PageHeader } from "@/components/ui";
import { getDb } from "@/db";
import { dailyStats, leads, objectives, posts, products, trackedLinks, type ObjectiveMetric } from "@/db/schema";
import { requireSession } from "@/server/auth";

export const metadata: Metadata = { title: "Analytics" };
export const dynamic = "force-dynamic";

const METRICS = [
  { key: "landing_views", label: "Landing views" },
  { key: "link_clicks", label: "Link clicks" },
  { key: "signups", label: "Sign-ups" },
] as const;

function Spark({ values, label }: { values: number[]; label: string }) {
  const max = Math.max(1, ...values);
  const w = 4;
  const gap = 1;
  const h = 28;
  return (
    <svg role="img" aria-label={label} width={values.length * (w + gap)} height={h} className="text-teal-700 dark:text-teal-400">
      {values.map((v, i) => {
        const bh = v === 0 ? 1 : Math.max(2, Math.round((v / max) * h));
        return <rect key={i} x={i * (w + gap)} y={h - bh} width={w} height={bh} fill="currentColor" opacity={v === 0 ? 0.25 : 1} />;
      })}
    </svg>
  );
}

function sumMetrics(m: Record<string, number> | null): number {
  if (!m) return 0;
  return Object.values(m).reduce((a, v) => a + (typeof v === "number" && Number.isFinite(v) ? v : 0), 0);
}

export default async function AnalyticsPage() {
  const { organization: org } = await requireSession();
  const db = await getDb();
  const o = org.id;
  const since = new Date(Date.now() - 30 * 86_400_000);
  const sinceDay = since.toISOString().slice(0, 10);

  const [productList, stats, postRows, links, objs] = await Promise.all([
    db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, o)).orderBy(products.name),
    db.select().from(dailyStats).where(and(eq(dailyStats.organizationId, o), gte(dailyStats.day, sinceDay))),
    db
      .select({ productId: posts.productId, channel: posts.channel, status: posts.status, metrics: posts.metrics, publishedAt: posts.publishedAt })
      .from(posts)
      .where(eq(posts.organizationId, o)),
    db.select().from(trackedLinks).where(eq(trackedLinks.organizationId, o)).orderBy(desc(trackedLinks.clicks)).limit(200),
    db.select().from(objectives).where(eq(objectives.organizationId, o)).orderBy(objectives.createdAt),
  ]);

  const days: string[] = [];
  for (let i = 29; i >= 0; i--) days.push(new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10));

  async function objectiveValue(obj: (typeof objs)[number]): Promise<{ value: number | null; source: string }> {
    const from = new Date(Date.now() - obj.periodDays * 86_400_000);
    const fromDay = from.toISOString().slice(0, 10);
    const m: ObjectiveMetric = obj.metric;
    if (m === "leads") {
      const [r] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(leads)
        .where(and(eq(leads.organizationId, o), eq(leads.productId, obj.productId), gte(leads.createdAt, from)));
      return { value: r.n, source: "leads table" };
    }
    if (m === "landing_views" || m === "link_clicks") {
      const rows = stats.length ? await db
        .select({ n: sql<number>`coalesce(sum(${dailyStats.value}), 0)::int`, c: sql<number>`count(*)::int` })
        .from(dailyStats)
        .where(and(eq(dailyStats.organizationId, o), eq(dailyStats.productId, obj.productId), eq(dailyStats.metric, m), gte(dailyStats.day, fromDay))) : [{ n: 0, c: 0 }];
      return { value: rows[0].c ? rows[0].n : null, source: "daily_stats counters" };
    }
    if (m === "engagement") {
      const withMetrics = postRows.filter((p) => p.productId === obj.productId && p.metrics && p.publishedAt && p.publishedAt >= from);
      return { value: withMetrics.length ? withMetrics.reduce((a, p) => a + sumMetrics(p.metrics), 0) : null, source: "post metrics collected from platforms" };
    }
    const real = postRows.filter((p) => p.productId === obj.productId && p.status === "published" && p.publishedAt && p.publishedAt >= from).length;
    return { value: real, source: "posts with status published (real, not simulated)" };
  }
  const objValues = await Promise.all(objs.map(objectiveValue));

  return (
    <>
      <PageHeader title="Analytics" subtitle="Last 30 days, from first-party counters and platform data. Where nothing was measured, it says so." />
      {productList.length === 0 && <Empty>No products yet.</Empty>}
      <div className="space-y-8">
        {productList.map((p) => {
          const ps = stats.filter((s) => s.productId === p.id);
          const pPosts = postRows.filter((r) => r.productId === p.id);
          const withMetrics = pPosts.filter((r) => r.metrics);
          const engagement = new Map<string, number>();
          for (const r of withMetrics)
            for (const [k, v] of Object.entries(r.metrics ?? {})) if (typeof v === "number") engagement.set(k, (engagement.get(k) ?? 0) + v);
          const pLinks = links.filter((l) => l.productId === p.id).slice(0, 5);
          const pObjs = objs.map((ob, i) => ({ ob, v: objValues[i] })).filter((x) => x.ob.productId === p.id);
          const byChannel = new Map<string, Map<string, number>>();
          for (const r of pPosts) {
            const c = byChannel.get(r.channel) ?? new Map<string, number>();
            c.set(r.status, (c.get(r.status) ?? 0) + 1);
            byChannel.set(r.channel, c);
          }
          const dayRows = days.filter((d) => ps.some((s) => s.day === d));

          return (
            <section key={p.id} aria-labelledby={`p-${p.id}`} className="space-y-4">
              <h2 id={`p-${p.id}`} className="text-xl font-semibold text-stone-900 dark:text-stone-50">{p.name}</h2>
              <div className="grid gap-4 lg:grid-cols-2">
                <Card>
                  <CardTitle>Daily counters</CardTitle>
                  <p className="-mt-2 mb-3 text-xs text-stone-500">Source: daily_stats (cookieless first-party counters).</p>
                  <div className="mb-4 grid gap-3 sm:grid-cols-3">
                    {METRICS.map((m) => {
                      const rows = ps.filter((s) => s.metric === m.key);
                      const total = rows.reduce((a, s) => a + s.value, 0);
                      return (
                        <div key={m.key}>
                          <p className="text-xs text-stone-500">{m.label}</p>
                          {rows.length === 0 ? (
                            <p className="text-sm text-stone-500">not measured</p>
                          ) : (
                            <>
                              <p className="text-lg font-semibold">{total}</p>
                              <Spark values={days.map((d) => rows.find((s) => s.day === d)?.value ?? 0)} label={`${m.label} per day over the last 30 days, total ${total}`} />
                            </>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  {dayRows.length > 0 && (
                    <details>
                      <summary className="cursor-pointer text-sm text-teal-700 dark:text-teal-400">Show daily table ({dayRows.length} days with data)</summary>
                      <div className={`${tableWrap} mt-2 max-h-72 overflow-y-auto`}>
                        <table className={tableCls}>
                          <caption className="sr-only">Daily counters for {p.name}</caption>
                          <thead>
                            <tr>
                              <th scope="col" className={th}>Day</th>
                              {METRICS.map((m) => (
                                <th key={m.key} scope="col" className={th}>{m.label}</th>
                              ))}
                            </tr>
                          </thead>
                          <tbody className={rowCls}>
                            {[...dayRows].reverse().map((d) => (
                              <tr key={d}>
                                <th scope="row" className={`${td} font-normal`}>{d}</th>
                                {METRICS.map((m) => (
                                  <td key={m.key} className={td}>{ps.find((s) => s.day === d && s.metric === m.key)?.value ?? "—"}</td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </details>
                  )}
                </Card>

                <Card>
                  <CardTitle>Posts by channel and status</CardTitle>
                  <p className="-mt-2 mb-3 text-xs text-stone-500">Source: posts table. Simulated posts were never sent.</p>
                  {pPosts.length === 0 ? (
                    <Empty>No posts yet.</Empty>
                  ) : (
                    <ul className="space-y-1.5 text-sm">
                      {[...byChannel.entries()].map(([ch, st]) => (
                        <li key={ch} className="flex flex-wrap items-center gap-2">
                          <span className="w-24 font-medium">{CHANNEL_NAMES[ch] ?? ch}</span>
                          {[...st.entries()].map(([s, n]) => (
                            <span key={s} className="inline-flex items-center gap-1"><StatePill status={s} /> {n}</span>
                          ))}
                        </li>
                      ))}
                    </ul>
                  )}
                </Card>

                <Card>
                  <CardTitle>Engagement</CardTitle>
                  <p className="-mt-2 mb-3 text-xs text-stone-500">Source: metrics reported by platforms for published posts.</p>
                  {withMetrics.length === 0 ? (
                    <p className="text-sm text-stone-500">Not measured. No post has had metrics collected yet.</p>
                  ) : (
                    <>
                      <p className="mb-2 text-sm">Metrics collected for {withMetrics.length} of {pPosts.length} posts.</p>
                      <ul className="grid grid-cols-2 gap-2 text-sm">
                        {[...engagement.entries()].map(([k, v]) => (
                          <li key={k}><span className="text-stone-500">{k}</span> <strong>{v}</strong></li>
                        ))}
                      </ul>
                    </>
                  )}
                </Card>

                <Card>
                  <CardTitle>Top tracked links</CardTitle>
                  <p className="-mt-2 mb-3 text-xs text-stone-500">Source: tracked_links click counters.</p>
                  {pLinks.length === 0 ? (
                    <p className="text-sm text-stone-500">No tracked links yet.</p>
                  ) : (
                    <ul className="divide-y divide-stone-100 text-sm dark:divide-stone-800">
                      {pLinks.map((l) => (
                        <li key={l.code} className="flex items-center justify-between gap-3 py-1.5">
                          <span className="min-w-0 truncate"><code className="text-xs">/l/{l.code}</code> <span className="text-stone-500">→ {l.targetUrl}</span></span>
                          <strong>{l.clicks}</strong>
                        </li>
                      ))}
                    </ul>
                  )}
                </Card>
              </div>

              <Card>
                <CardTitle>Objectives</CardTitle>
                {pObjs.length === 0 ? (
                  <p className="text-sm text-stone-500">No objectives set.</p>
                ) : (
                  <ul className="space-y-3">
                    {pObjs.map(({ ob, v }) => {
                      const pct = v.value === null ? null : Math.min(100, Math.round((v.value / Math.max(1, ob.target)) * 100));
                      return (
                        <li key={ob.id} className="text-sm">
                          <p>
                            <span className="font-medium">{ob.title}</span> <Pill>{ob.status}</Pill>
                          </p>
                          <p className="text-xs text-stone-500">
                            {ob.metric.replace("_", " ")} over {ob.periodDays} days, target {ob.target}. Source: {v.source}.
                          </p>
                          {pct === null ? (
                            <p className="mt-1 text-stone-500">Not measured yet.</p>
                          ) : (
                            <div className="mt-1 flex items-center gap-2">
                              <progress className="h-2 w-48 max-w-full" max={100} value={pct} aria-label={`${ob.title} progress`} />
                              <span>{v.value} of {ob.target} ({pct}%)</span>
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </Card>
            </section>
          );
        })}
      </div>
    </>
  );
}
