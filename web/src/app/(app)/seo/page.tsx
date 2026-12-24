import { and, desc, eq, ne } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { SubmitButton } from "@/components/client";
import { Callout, Pill, parseId, pillLink, tableCls, tableWrap, td, th } from "@/components/cc";
import { Card, CardTitle, Empty, PageHeader, btnPrimary, btnSecondary } from "@/components/ui";
import { getDb } from "@/db";
import { competitors, findings, keywords, linkChecks, pages, products } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { competitorItems } from "@/server/publishing/facts";
import { searchConsoleFor } from "@/server/publishing/search-performance";
import { clusterKeywords, isCoveredBy, norm } from "@/server/publishing/seo-utils";
import { queueSeoTask, syncSearchNow } from "./actions";

export const metadata: Metadata = { title: "SEO Intelligence Center" };
export const dynamic = "force-dynamic";
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

const SIGNAL_LABELS: Record<string, string> = {
  matching_items: "matching discussions",
  stackexchange_views: "Stack Exchange views",
  stackexchange_score: "Stack Exchange score",
  hackernews_points: "Hacker News points",
  github_stars: "GitHub stars",
};

function Queue({ productId, task, text, primary }: { productId: number; task: string; text: string; primary?: boolean }) {
  return (
    <form action={queueSeoTask}>
      <input type="hidden" name="productId" value={productId} />
      <input type="hidden" name="task" value={task} />
      <SubmitButton className={primary ? btnPrimary : btnSecondary} pendingText="Queuing...">
        {text}
      </SubmitButton>
    </form>
  );
}

export default async function SeoPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { organization: org, role } = await requireSession();
  const canEdit = hasRole(role, "admin");
  const sp = await searchParams;
  const db = await getDb();
  const productList = await db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, org.id)).orderBy(products.name);
  const product = productList.find((p) => p.id === parseId(one(sp.product))) ?? productList[0];
  const header = <PageHeader title="SEO Intelligence Center" subtitle="Keywords, topic clusters, content gaps, page freshness and search performance. Signals are observed counts, never invented search volumes." />;
  if (!product) {
    return (
      <>
        {header}
        <Empty>Add a product first.</Empty>
      </>
    );
  }
  const [kws, pageRows, questions, comps, gsc] = await Promise.all([
    db.select().from(keywords).where(and(eq(keywords.organizationId, org.id), eq(keywords.productId, product.id), ne(keywords.status, "dismissed"))).orderBy(desc(keywords.score)),
    db.select().from(pages).where(and(eq(pages.organizationId, org.id), eq(pages.productId, product.id))),
    db.select().from(findings).where(and(eq(findings.organizationId, org.id), eq(findings.productId, product.id), eq(findings.category, "question"), ne(findings.status, "dismissed"))).orderBy(desc(findings.createdAt)).limit(40),
    db.select().from(competitors).where(and(eq(competitors.organizationId, org.id), eq(competitors.productId, product.id), eq(competitors.status, "confirmed"))),
    searchConsoleFor(db, org.id),
  ]);
  const checks = await db.select().from(linkChecks).where(eq(linkChecks.organizationId, org.id));
  const brokenBy = new Map<number, number>();
  for (const c of checks) if (!c.ok) brokenBy.set(c.pageId, (brokenBy.get(c.pageId) ?? 0) + 1);

  const live = pageRows.filter((p) => p.status === "published");
  const { clusters, rest } = clusterKeywords(kws);
  const uncoveredKeywords = kws.filter((k) => !isCoveredBy(pageRows, k.keyword));
  const uncoveredQuestions = questions.filter((q) => !isCoveredBy(pageRows, q.title));
  const pageCorpus = pageRows.filter((p) => p.status !== "archived" && p.status !== "rejected").map((p) => norm(`${p.title} ${p.keyword} ${p.body}`)).join(" ");
  const topicGaps = comps.flatMap((c) => competitorItems(c.profile).filter((i) => i.kind === "feature" && !pageCorpus.includes(norm(i.text))).map((i) => ({ competitor: c.name, topic: i.text, quote: i.quote })));
  const withGsc = kws.filter((k) => (k.signals.gsc_impressions ?? 0) > 0 || (k.signals.gsc_clicks ?? 0) > 0);
  const now = Date.now();

  return (
    <>
      {header}
      <nav aria-label="Product" className="mb-4 flex flex-wrap gap-2">
        {productList.map((p) => (
          <Link key={p.id} href={`/seo?product=${p.id}`} className={pillLink(p.id === product.id)} aria-current={p.id === product.id ? "page" : undefined}>
            {p.name}
          </Link>
        ))}
      </nav>
      {canEdit && (
        <div className="mb-5 flex flex-wrap gap-2">
          <Queue productId={product.id} task="seo" text="Research keywords" primary />
          <Queue productId={product.id} task="content" text="Write SEO content" />
          <Queue productId={product.id} task="site_maintenance" text="Check freshness and links" />
          <Link href={`/publishing?product=${product.id}`} className={btnSecondary}>
            Publishing Studio
          </Link>
        </div>
      )}
      <div className="space-y-6">
        <Card>
          <CardTitle>Search performance</CardTitle>
          {gsc ? (
            <>
              <p className="mb-3 text-sm text-stone-600 dark:text-stone-400">
                From Google Search Console ({gsc.accountLabel || "connected"}), last 28 days, matched to your keywords. Updated by the maintenance task.
              </p>
              {canEdit && (
                <form action={syncSearchNow} className="mb-3">
                  <input type="hidden" name="productId" value={product.id} />
                  <SubmitButton className={btnSecondary} pendingText="Syncing...">
                    Sync now
                  </SubmitButton>
                </form>
              )}
              {withGsc.length === 0 ? (
                <Empty>No keyword has search data yet. Keywords appear here once Google reports impressions for the same query.</Empty>
              ) : (
                <div className={tableWrap}>
                  <table className={tableCls}>
                    <thead>
                      <tr>
                        <th className={th}>Query</th>
                        <th className={th}>Clicks</th>
                        <th className={th}>Impressions</th>
                        <th className={th}>Avg. position</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-stone-100 dark:divide-stone-800">
                      {withGsc.map((k) => (
                        <tr key={k.id}>
                          <td className={td}>{k.keyword}</td>
                          <td className={td}>{k.signals.gsc_clicks ?? 0}</td>
                          <td className={td}>{k.signals.gsc_impressions ?? 0}</td>
                          <td className={td}>{k.signals.gsc_position ?? "-"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          ) : (
            <Callout tone="amber" title="Awaiting configuration">
              Connect Google Search Console in Settings, Connections to see clicks, impressions and positions. Until then AURA shows no search performance numbers at all, because it never estimates them.
            </Callout>
          )}
        </Card>

        <Card>
          <CardTitle>Keywords</CardTitle>
          {kws.length === 0 ? (
            <Empty>No keywords yet. Run keyword research.</Empty>
          ) : (
            <div className={tableWrap}>
              <table className={tableCls}>
                <thead>
                  <tr>
                    <th className={th}>Keyword</th>
                    <th className={th}>Intent</th>
                    <th className={th}>Observed demand signals (not search volume)</th>
                    <th className={th}>Page</th>
                    <th className={th}>Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100 dark:divide-stone-800">
                  {kws.map((k) => {
                    const covering = pageRows.find((p) => p.status !== "archived" && p.status !== "rejected" && norm(p.keyword) === norm(k.keyword));
                    return (
                      <tr key={k.id}>
                        <td className={`${td} font-medium`}>{k.keyword}</td>
                        <td className={td}>{k.intent}</td>
                        <td className={`${td} text-xs`}>
                          {Object.entries(k.signals)
                            .filter(([key]) => SIGNAL_LABELS[key])
                            .map(([key, v]) => `${v} ${SIGNAL_LABELS[key]}`)
                            .join(", ") || "none observed"}
                          {k.signals.gsc_impressions !== undefined && <div className="text-teal-700 dark:text-teal-300">Google: {k.signals.gsc_clicks ?? 0} clicks, {k.signals.gsc_impressions} impressions, position {k.signals.gsc_position}</div>}
                        </td>
                        <td className={td}>{covering ? <Link className="text-teal-700 underline" href={`/publishing?product=${product.id}&page=${covering.id}`}>{covering.status}</Link> : <span className="text-stone-500">none</span>}</td>
                        <td className={td}>{k.status}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card>
          <CardTitle>Topic clusters</CardTitle>
          {clusters.length === 0 ? (
            <Empty>No keywords share a topic yet.</Empty>
          ) : (
            <ul className="space-y-3 text-sm">
              {clusters.map((c) => (
                <li key={c.label}>
                  <span className="font-semibold">{c.label}</span> <span className="text-stone-500">({c.items.length})</span>: {c.items.map((k) => k.keyword).join(" · ")}
                </li>
              ))}
            </ul>
          )}
          {rest.length > 0 && <p className="mt-3 text-xs text-stone-500">{rest.length} keyword(s) do not share a topic with another.</p>}
        </Card>

        <Card>
          <CardTitle>Content gaps</CardTitle>
          <div className="grid gap-5 md:grid-cols-3 text-sm">
            <section>
              <h3 className="mb-1 font-semibold">Keywords without a page ({uncoveredKeywords.length})</h3>
              {uncoveredKeywords.length === 0 ? <p className="text-stone-500">None.</p> : <ul className="ml-4 list-disc">{uncoveredKeywords.slice(0, 12).map((k) => <li key={k.id}>{k.keyword}</li>)}</ul>}
            </section>
            <section>
              <h3 className="mb-1 font-semibold">Questions without an answer page ({uncoveredQuestions.length})</h3>
              {uncoveredQuestions.length === 0 ? <p className="text-stone-500">None.</p> : <ul className="ml-4 list-disc">{uncoveredQuestions.slice(0, 12).map((q) => <li key={q.id}>{q.title}</li>)}</ul>}
            </section>
            <section>
              <h3 className="mb-1 font-semibold">Competitor topics we do not cover ({topicGaps.length})</h3>
              {topicGaps.length === 0 ? <p className="text-stone-500">None (from quoted competitor profiles).</p> : <ul className="ml-4 list-disc">{topicGaps.slice(0, 12).map((g, i) => <li key={i} title={g.quote}>{g.topic} <span className="text-stone-500">({g.competitor})</span></li>)}</ul>}
            </section>
          </div>
        </Card>

        <Card>
          <CardTitle>Published pages</CardTitle>
          {live.length === 0 ? (
            <Empty>Nothing is published yet.</Empty>
          ) : (
            <div className={tableWrap}>
              <table className={tableCls}>
                <thead>
                  <tr>
                    <th className={th}>Page</th>
                    <th className={th}>Target</th>
                    <th className={th}>Freshness</th>
                    <th className={th}>Links</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100 dark:divide-stone-800">
                  {live.map((p) => {
                    const stale = p.freshUntil ? p.freshUntil.getTime() < now : false;
                    const broken = brokenBy.get(p.id) ?? 0;
                    return (
                      <tr key={p.id}>
                        <td className={td}>
                          <Link className="font-medium text-teal-700 underline" href={`/publishing?product=${product.id}&page=${p.id}`}>
                            {p.title}
                          </Link>
                        </td>
                        <td className={td}>{p.target}</td>
                        <td className={td}>
                          <Pill tone={stale ? "amber" : "green"}>{stale ? "needs re-check" : p.freshUntil ? `fresh until ${p.freshUntil.toISOString().slice(0, 10)}` : "no date"}</Pill>
                        </td>
                        <td className={td}>{broken > 0 ? <Pill tone="red">{broken} broken</Pill> : p.lastCheckedAt ? <Pill tone="green">ok</Pill> : <Pill>not checked</Pill>}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </>
  );
}
