import { and, desc, eq, ilike, ne, notInArray, or, sql } from "drizzle-orm";
import Link from "next/link";
import type { Metadata } from "next";
import { Pill, parseId, pillLink, timeAgo, th, td, tableCls, tableWrap, rowCls } from "@/components/cc";
import { Card, CardTitle, Empty, PageHeader, btnSecondary, input } from "@/components/ui";
import { getDb } from "@/db";
import { EVIDENCE_SOURCES, evidence, findings, products, type EvidenceSource, type FindingCategory } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { ClaimLegend, FindingCard, NoticeBar, ProductPicker, QueueButton } from "./parts";

export const metadata: Metadata = { title: "Market Radar" };
export const dynamic = "force-dynamic";

const GROUPS: { category: FindingCategory; title: string }[] = [
  { category: "demand", title: "Demand" },
  { category: "pain", title: "Pain points" },
  { category: "question", title: "Questions people ask" },
  { category: "feature_request", title: "Feature requests" },
  { category: "alternative_request", title: "Alternative requests" },
  { category: "trend", title: "Trends" },
  { category: "segment", title: "Segments" },
  { category: "pricing", title: "Pricing" },
  { category: "keyword", title: "Keywords" },
  { category: "community", title: "Community" },
  { category: "directory", title: "Directories" },
  { category: "partner", title: "Partners" },
];
const PAGE_SIZE = 20;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function MarketPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { organization: org, role } = await requireSession();
  const sp = await searchParams;
  const canEdit = hasRole(role, "admin");
  const db = await getDb();
  const list = await db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, org.id)).orderBy(products.name);
  if (list.length === 0) {
    return (
      <>
        <PageHeader title="Market Radar" subtitle="What the public evidence says about demand, pain and questions in your market." />
        <Empty>Add a product first, then Aura can research its market.</Empty>
      </>
    );
  }
  const requested = parseId(one(sp.product));
  const productId = list.find((p) => p.id === requested)?.id ?? list[0]!.id;
  const tab = one(sp.tab) === "evidence" ? "evidence" : "findings";
  const showDismissed = one(sp.show) === "dismissed";
  const base = `/market?product=${productId}`;
  const now = Date.now();

  return (
    <>
      <PageHeader
        title="Market Radar"
        subtitle="Findings from public evidence. Every finding links to its source, date and quote."
        action={
          canEdit ? (
            <div className="flex flex-wrap gap-2">
              <QueueButton productId={productId} task="market" back="/market">Run market research</QueueButton>
              <QueueButton productId={productId} task="customer" back="/market">Run customer insight</QueueButton>
            </div>
          ) : undefined
        }
      />
      <NoticeBar notice={one(sp.notice)} />
      <ProductPicker base="/market" list={list} selected={productId} />
      <nav aria-label="Sections" className="mb-5 flex gap-2">
        <Link href={base} className={pillLink(tab === "findings")}>Findings</Link>
        <Link href={`${base}&tab=evidence`} className={pillLink(tab === "evidence")}>Evidence explorer</Link>
      </nav>
      {tab === "findings" ? (
        <FindingsTab db={db} orgId={org.id} productId={productId} canEdit={canEdit} now={now} showDismissed={showDismissed} base={base} />
      ) : (
        <EvidenceTab db={db} orgId={org.id} productId={productId} sp={sp} base={base} />
      )}
    </>
  );
}

async function FindingsTab({ db, orgId, productId, canEdit, now, showDismissed, base }: { db: Awaited<ReturnType<typeof getDb>>; orgId: number; productId: number; canEdit: boolean; now: number; showDismissed: boolean; base: string }) {
  const rows = await db
    .select()
    .from(findings)
    .where(
      and(
        eq(findings.organizationId, orgId),
        eq(findings.productId, productId),
        notInArray(findings.category, ["competitor", "competitor_change", "product_gap"]),
        showDismissed ? undefined : ne(findings.status, "dismissed"),
      ),
    )
    .orderBy(desc(findings.confidence), desc(findings.createdAt));
  return (
    <>
      <ClaimLegend />
      {rows.length === 0 ? (
        <Empty>No findings yet. Run market research or customer insight. Nothing is shown unless it was found in public evidence.</Empty>
      ) : (
        <div className="space-y-6">
          {GROUPS.map(({ category, title }) => {
            const group = rows.filter((r) => r.category === category);
            if (!group.length) return null;
            return (
              <Card key={category}>
                <CardTitle>{title} ({group.length})</CardTitle>
                <ul className="space-y-3">{group.map((f) => <FindingCard key={f.id} f={f} canEdit={canEdit} now={now} />)}</ul>
              </Card>
            );
          })}
        </div>
      )}
      <p className="mt-4 text-sm">
        <Link href={showDismissed ? base : `${base}&show=dismissed`} className="underline">{showDismissed ? "Hide dismissed findings" : "Show dismissed findings"}</Link>
      </p>
    </>
  );
}

async function EvidenceTab({ db, orgId, productId, sp, base }: { db: Awaited<ReturnType<typeof getDb>>; orgId: number; productId: number; sp: Record<string, string | string[] | undefined>; base: string }) {
  const q = (one(sp.q) ?? "").trim().slice(0, 100);
  const source = (EVIDENCE_SOURCES as readonly string[]).includes(one(sp.source) ?? "") ? (one(sp.source) as EvidenceSource) : null;
  const page = Math.max(1, parseId(one(sp.page)) ?? 1);
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const where = and(
    eq(evidence.organizationId, orgId),
    eq(evidence.productId, productId),
    source ? eq(evidence.source, source) : undefined,
    q ? or(ilike(evidence.title, like), ilike(evidence.excerpt, like)) : undefined,
  );
  const [rows, [{ n }]] = await Promise.all([
    db.select().from(evidence).where(where).orderBy(desc(evidence.collectedAt), desc(evidence.id)).limit(PAGE_SIZE).offset((page - 1) * PAGE_SIZE),
    db.select({ n: sql<number>`count(*)::int` }).from(evidence).where(where),
  ]);
  const pages = Math.max(1, Math.ceil(n / PAGE_SIZE));
  const link = (p: number) => `${base}&tab=evidence${q ? `&q=${encodeURIComponent(q)}` : ""}${source ? `&source=${source}` : ""}&page=${p}`;
  return (
    <Card>
      <CardTitle>Evidence explorer ({n})</CardTitle>
      <form method="get" action="/market" className="mb-4 flex flex-wrap gap-2">
        <input type="hidden" name="product" value={productId} />
        <input type="hidden" name="tab" value="evidence" />
        <input name="q" defaultValue={q} placeholder="Search titles and excerpts" aria-label="Search evidence" className={`${input} max-w-sm`} maxLength={100} />
        <select name="source" defaultValue={source ?? ""} aria-label="Source" className={`${input} max-w-[10rem]`}>
          <option value="">All sources</option>
          {EVIDENCE_SOURCES.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <button type="submit" className={btnSecondary}>Search</button>
      </form>
      {rows.length === 0 ? (
        <Empty>No evidence matches. Run market research to collect public discussions and pages.</Empty>
      ) : (
        <div className={tableWrap}>
          <table className={tableCls}>
            <thead><tr><th className={th}>Item</th><th className={th}>Source</th><th className={th}>Published</th><th className={th}>Collected</th></tr></thead>
            <tbody className={rowCls}>
              {rows.map((e) => (
                <tr key={e.id}>
                  <td className={td}>
                    <a href={e.url} target="_blank" rel="noopener noreferrer nofollow" className="font-medium underline">{e.title || e.url}</a>
                    <p className="mt-1 line-clamp-3 text-xs text-stone-500">{e.excerpt}</p>
                  </td>
                  <td className={td}><Pill>{e.source}</Pill></td>
                  <td className={td}>{e.publishedAt ? e.publishedAt.toISOString().slice(0, 10) : "unknown"}</td>
                  <td className={td}>{timeAgo(e.collectedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="mt-4 flex items-center gap-3 text-sm">
        {page > 1 && <Link href={link(page - 1)} className="underline">Previous</Link>}
        <span className="text-stone-500">Page {page} of {pages}</span>
        {page < pages && <Link href={link(page + 1)} className="underline">Next</Link>}
      </div>
    </Card>
  );
}
