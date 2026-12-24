import { and, desc, eq } from "drizzle-orm";
import { Check, X } from "lucide-react";
import type { Metadata } from "next";
import { Callout, Pill, parseId, timeAgo, th, td, tableCls, tableWrap, rowCls } from "@/components/cc";
import { Card, CardTitle, Empty, PageHeader, btnGhost, btnPrimary, input, label } from "@/components/ui";
import { SubmitButton } from "@/components/client";
import { getDb } from "@/db";
import { competitors, findings, products } from "@/db/schema";
import { buildComparison, type CompetitorProfile } from "@/server/agents/intel";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { FindingCard, NoticeBar, ProductPicker, QueueButton } from "../market/parts";
import { addCompetitor, decideCompetitor } from "./actions";

export const metadata: Metadata = { title: "Competitor Radar" };
export const dynamic = "force-dynamic";
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function CompetitorsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { organization: org, role } = await requireSession();
  const sp = await searchParams;
  const canEdit = hasRole(role, "admin");
  const db = await getDb();
  const list = await db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, org.id)).orderBy(products.name);
  if (list.length === 0) {
    return (
      <>
        <PageHeader title="Competitor Radar" subtitle="Track who you compete with and what changes on their public pages." />
        <Empty>Add a product first.</Empty>
      </>
    );
  }
  const productId = list.find((p) => p.id === parseId(one(sp.product)))?.id ?? list[0]!.id;
  const now = Date.now();
  const mine = and(eq(competitors.organizationId, org.id), eq(competitors.productId, productId));
  const [all, changes, gaps, comparison] = await Promise.all([
    db.select().from(competitors).where(mine).orderBy(competitors.name),
    db.select().from(findings).where(and(eq(findings.organizationId, org.id), eq(findings.productId, productId), eq(findings.category, "competitor_change"))).orderBy(desc(findings.createdAt)).limit(15),
    db.select().from(findings).where(and(eq(findings.organizationId, org.id), eq(findings.productId, productId), eq(findings.category, "product_gap"))).orderBy(desc(findings.createdAt)).limit(10),
    buildComparison(db, org.id, productId),
  ]);
  const candidates = all.filter((c) => c.status === "candidate");
  const confirmed = all.filter((c) => c.status === "confirmed");

  return (
    <>
      <PageHeader
        title="Competitor Radar"
        subtitle="Candidates come from public evidence and are never confirmed automatically. Comparisons only state what a quote supports."
        action={
          canEdit ? (
            <div className="flex flex-wrap gap-2">
              <QueueButton productId={productId} task="competitor_discovery" back="/competitors">Find competitors</QueueButton>
              <QueueButton productId={productId} task="competitor_radar" back="/competitors">Check for changes</QueueButton>
            </div>
          ) : undefined
        }
      />
      <NoticeBar notice={one(sp.notice)} error={one(sp.error)} />
      <ProductPicker base="/competitors" list={list} selected={productId} />

      <div className="space-y-6">
        <Card>
          <CardTitle>Candidates to review ({candidates.length})</CardTitle>
          {candidates.length === 0 ? (
            <Empty>No candidates. Run &ldquo;Find competitors&rdquo; or add one below.</Empty>
          ) : (
            <ul className="space-y-3">
              {candidates.map((c) => (
                <li key={c.id} className="rounded-lg border border-stone-200 bg-stone-50 p-3 dark:border-stone-800 dark:bg-stone-950/50">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{c.name}</span>
                    <Pill tone="amber">candidate</Pill>
                    {c.website && <a href={c.website} target="_blank" rel="noopener noreferrer nofollow" className="text-sm underline">{c.website}</a>}
                    {canEdit && (
                      <div className="ml-auto flex gap-2">
                        <form action={decideCompetitor.bind(null, c.id, "confirmed")}><button type="submit" className={btnGhost}><Check className="size-4" aria-hidden /> Confirm</button></form>
                        <form action={decideCompetitor.bind(null, c.id, "dismissed")}><button type="submit" className={btnGhost}><X className="size-4" aria-hidden /> Dismiss</button></form>
                      </div>
                    )}
                  </div>
                  {c.description && <p className="mt-1 text-sm text-stone-700 dark:text-stone-300">{c.description}</p>}
                  <p className="mt-1 text-xs text-stone-500">{c.evidenceIds.length} evidence item(s) · found by {c.discoveredBy} · {timeAgo(c.createdAt)}{c.website ? "" : " · no website known; add one after confirming"}</p>
                </li>
              ))}
            </ul>
          )}
        </Card>

        {canEdit && (
          <Card>
            <CardTitle>Add a competitor</CardTitle>
            <form action={addCompetitor.bind(null, productId)} className="grid gap-3 md:grid-cols-[1fr_1fr_auto] md:items-end">
              <div><label htmlFor="c-name" className={label}>Name</label><input id="c-name" name="name" required minLength={2} maxLength={80} className={input} /></div>
              <div><label htmlFor="c-site" className={label}>Website</label><input id="c-site" name="website" type="url" required placeholder="https://example.com" className={input} /></div>
              <SubmitButton className={btnPrimary} pendingText="Adding…">Add and confirm</SubmitButton>
            </form>
            <p className="mt-2 text-xs text-stone-500">Only public pages are checked, politely, a few pages per competitor. Nothing private is ever accessed.</p>
          </Card>
        )}

        <Card>
          <CardTitle>Confirmed competitors ({confirmed.length})</CardTitle>
          {confirmed.length === 0 ? (
            <Empty>Confirm a candidate or add a competitor to start monitoring.</Empty>
          ) : (
            <ul className="space-y-4">
              {confirmed.map((c) => {
                const p = c.profile as CompetitorProfile;
                const sections: [string, { text: string; quote: string; sourceUrl: string }[]][] = [
                  ["Features", (p.features ?? []).map((f) => ({ text: f.name, quote: f.quote, sourceUrl: f.sourceUrl }))],
                  ["Pricing", (p.pricing ?? []).map((f) => ({ text: `${f.plan}: ${f.price}`, quote: f.quote, sourceUrl: f.sourceUrl }))],
                  ["Audience", p.audience ?? []],
                  ["Positioning", p.positioning ?? []],
                ];
                return (
                  <li key={c.id} className="rounded-lg border border-stone-200 p-3 dark:border-stone-800">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{c.name}</span>
                      {c.website ? <a href={c.website} target="_blank" rel="noopener noreferrer nofollow" className="text-sm underline">{c.website}</a> : <Pill tone="amber">no website</Pill>}
                      <span className="text-xs text-stone-500">{c.lastCheckedAt ? `checked ${timeAgo(c.lastCheckedAt)}` : "not checked yet"}</span>
                      {canEdit && <form action={decideCompetitor.bind(null, c.id, "dismissed")} className="ml-auto"><button type="submit" className={btnGhost}>Stop tracking</button></form>}
                    </div>
                    {sections.some(([, items]) => items.length) ? (
                      <div className="mt-2 grid gap-3 md:grid-cols-2">
                        {sections.map(([title, items]) => items.length > 0 && (
                          <div key={title}>
                            <h3 className="text-xs font-semibold uppercase tracking-wide text-stone-500">{title}</h3>
                            <ul className="mt-1 space-y-1 text-sm">
                              {items.map((it, i) => (
                                <li key={i}>
                                  {it.text}
                                  <span className="block text-xs italic text-stone-500">&ldquo;{it.quote}&rdquo; <a href={it.sourceUrl} target="_blank" rel="noopener noreferrer nofollow" className="not-italic underline">page</a></span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="mt-2 text-sm text-stone-500">No profile yet. Every profile item needs a quote found on the competitor&apos;s own page, and profiles need an AI model.</p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </Card>

        <Card>
          <CardTitle>Recent changes</CardTitle>
          {changes.length === 0 ? <Empty>No changes detected yet. The first check records a baseline; later checks report differences.</Empty> : <ul className="space-y-3">{changes.map((f) => <FindingCard key={f.id} f={f} canEdit={canEdit} now={now} />)}</ul>}
        </Card>

        <Card>
          <CardTitle>Feature comparison</CardTitle>
          {comparison.verified ? (
            <Callout tone="teal" title="Verified">Every &ldquo;Yes&rdquo; below is backed by a quote still found on the cited public page. Unknown means no quote either way, not that the feature is missing.</Callout>
          ) : (
            <Callout tone="amber" title="Not fully verified">
              {comparison.rows.length === 0 ? "There is nothing to compare yet. " : "Some information is missing or unconfirmed. "}
              Do not publish this as a comparison. Unknown means no quote either way, not that the feature is missing.
            </Callout>
          )}
          {comparison.rows.length === 0 ? (
            <Empty>Run &ldquo;Check for changes&rdquo; on confirmed competitors so their features can be quoted.</Empty>
          ) : (
            <div className={tableWrap}>
              <table className={tableCls}>
                <thead>
                  <tr><th className={th}>Feature</th>{comparison.columns.map((c, i) => <th key={i} className={th}>{c.name}</th>)}</tr>
                </thead>
                <tbody className={rowCls}>
                  {comparison.rows.map((r) => (
                    <tr key={r.feature}>
                      <td className={td}>{r.feature}</td>
                      {r.cells.map((cell, i) => (
                        <td key={i} className={td}>
                          {cell.state === "yes" ? (
                            <>
                              <Pill tone="green">Yes</Pill>
                              <span className="mt-1 block text-xs italic text-stone-500">&ldquo;{cell.quote}&rdquo;{cell.sourceUrl && <> <a href={cell.sourceUrl} target="_blank" rel="noopener noreferrer nofollow" className="not-italic underline">source</a></>}</span>
                            </>
                          ) : <span className="text-stone-400">Unknown</span>}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        {gaps.length > 0 && (
          <Card>
            <CardTitle>Possible feature gaps</CardTitle>
            <ul className="space-y-3">{gaps.map((f) => <FindingCard key={f.id} f={f} canEdit={canEdit} now={now} />)}</ul>
          </Card>
        )}
      </div>
    </>
  );
}
