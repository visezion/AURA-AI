import { and, desc, eq, ne } from "drizzle-orm";
import { ExternalLink } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { CopyButton, SubmitButton } from "@/components/client";
import { Callout, Pill, parseId, pillLink, tableCls, tableWrap, td, th, timeAgo } from "@/components/cc";
import { Card, CardTitle, Empty, PageHeader, btnGhost, btnPrimary, btnSecondary, input } from "@/components/ui";
import { getDb } from "@/db";
import { findings, keywords, listingTargets, products } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { queueGrowthTask, setCommunityStatus, setKeywordStatus, setListingStatus } from "./actions";

export const metadata: Metadata = { title: "Growth Lab - Organic" };
export const dynamic = "force-dynamic";

const TABS = [
  { id: "keywords", label: "Keywords" },
  { id: "directories", label: "Directories" },
  { id: "community", label: "Community" },
] as const;

const SIGNAL_LABELS: Record<string, string> = {
  matching_items: "matching discussions",
  stackexchange_views: "Stack Exchange views",
  stackexchange_score: "Stack Exchange score",
  hackernews_points: "Hacker News points",
  github_stars: "GitHub stars",
};

const ext = { target: "_blank", rel: "noopener noreferrer nofollow" } as const;

function StatusButton({ action, id, status, label, extra }: { action: (f: FormData) => Promise<void>; id: number; status: string; label: string; extra?: Record<string, string> }) {
  return (
    <form action={action} className="inline">
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="status" value={status} />
      {Object.entries(extra ?? {}).map(([k, v]) => (
        <input key={k} type="hidden" name={k} value={v} />
      ))}
      <SubmitButton className={btnGhost}>{label}</SubmitButton>
    </form>
  );
}

function RunButton({ productId, task, label }: { productId: number; task: string; label: string }) {
  return (
    <form action={queueGrowthTask}>
      <input type="hidden" name="productId" value={productId} />
      <input type="hidden" name="task" value={task} />
      <SubmitButton className={btnPrimary} pendingText="Queuing...">{label}</SubmitButton>
    </form>
  );
}

export default async function GrowthPage({ searchParams }: { searchParams: Promise<{ product?: string; tab?: string }> }) {
  const { organization: org, role } = await requireSession();
  const sp = await searchParams;
  const canEdit = hasRole(role, "admin");
  const tab = TABS.find((t) => t.id === sp.tab)?.id ?? "keywords";
  const db = await getDb();
  const productList = await db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, org.id)).orderBy(products.name);
  const requested = parseId(sp.product);
  const product = productList.find((p) => p.id === requested) ?? productList[0];

  const header = <PageHeader title="Growth Lab - Organic" subtitle="Zero-budget growth: keywords, the questions people ask in public, and directories. Aura turns keywords and questions into articles it publishes on your own site and connected blogs; it never posts in other people's communities." />;
  if (!product) {
    return (
      <>
        {header}
        <Empty>Add a product first.</Empty>
      </>
    );
  }
  const link = (t: string, p = product.id) => `/growth?product=${p}&tab=${t}`;

  return (
    <>
      {header}
      <nav aria-label="Product" className="mb-4 flex flex-wrap gap-2">
        {productList.map((p) => (
          <Link key={p.id} href={link(tab, p.id)} className={pillLink(p.id === product.id)} aria-current={p.id === product.id ? "page" : undefined}>
            {p.name}
          </Link>
        ))}
      </nav>
      <nav aria-label="Section" className="mb-6 flex gap-2 border-b border-stone-200 pb-3 dark:border-stone-800">
        {TABS.map((t) => (
          <Link key={t.id} href={link(t.id)} className={pillLink(t.id === tab)} aria-current={t.id === tab ? "page" : undefined}>
            {t.label}
          </Link>
        ))}
      </nav>
      {tab === "keywords" && <KeywordsTab orgId={org.id} productId={product.id} canEdit={canEdit} />}
      {tab === "directories" && <DirectoriesTab orgId={org.id} productId={product.id} canEdit={canEdit} />}
      {tab === "community" && <CommunityTab orgId={org.id} productId={product.id} canEdit={canEdit} />}
    </>
  );
}

async function KeywordsTab({ orgId, productId, canEdit }: { orgId: number; productId: number; canEdit: boolean }) {
  const db = await getDb();
  const [rows, briefs] = await Promise.all([
    db.select().from(keywords).where(and(eq(keywords.organizationId, orgId), eq(keywords.productId, productId), ne(keywords.status, "dismissed"))).orderBy(desc(keywords.score)),
    db
      .select()
      .from(findings)
      .where(and(eq(findings.organizationId, orgId), eq(findings.productId, productId), eq(findings.category, "keyword"), ne(findings.status, "dismissed")))
      .orderBy(desc(findings.createdAt))
      .limit(10),
  ]);
  return (
    <div className="space-y-6">
      <Card>
        <CardTitle action={canEdit ? <RunButton productId={productId} task="seo" label="Research keywords" /> : undefined}>Keywords</CardTitle>
        <Callout tone="teal" title="Demand signals, not search volume">
          Numbers below are counts Aura observed in public discussions (questions found, views, points, stars). They are not search volumes, rankings or traffic estimates.
        </Callout>
        <div className="mt-4">
          {rows.length === 0 ? (
            <Empty>No keywords yet. Run keyword research to look for questions people ask about your topic.</Empty>
          ) : (
            <div className={tableWrap}>
              <table className={tableCls}>
                <thead>
                  <tr>
                    <th className={th}>Keyword</th>
                    <th className={th}>Intent</th>
                    <th className={th}>Observed demand signals (not search volume)</th>
                    <th className={th}>Score</th>
                    <th className={th}>Status</th>
                    {canEdit && <th className={th}>Actions</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100 dark:divide-stone-800">
                  {rows.map((k) => (
                    <tr key={k.id}>
                      <td className={`${td} font-medium`}>{k.keyword}</td>
                      <td className={td}>{k.intent}</td>
                      <td className={td}>
                        {Object.entries(k.signals).map(([key, v]) => (
                          <div key={key} className="text-xs">{v.toLocaleString()} {SIGNAL_LABELS[key] ?? key}</div>
                        ))}
                        <div className="text-xs text-stone-500">{k.evidenceIds.length} cited source{k.evidenceIds.length === 1 ? "" : "s"}</div>
                      </td>
                      <td className={td}>{k.score}</td>
                      <td className={td}><Pill tone={k.status === "target" ? "green" : "grey"}>{k.status}</Pill></td>
                      {canEdit && (
                        <td className={td}>
                          <StatusButton action={setKeywordStatus} id={k.id} status="target" label="Target" />
                          <StatusButton action={setKeywordStatus} id={k.id} status="covered" label="Covered" />
                          <StatusButton action={setKeywordStatus} id={k.id} status="dismissed" label="Dismiss" />
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Card>
      {briefs.length > 0 && (
        <Card>
          <CardTitle>Article briefs</CardTitle>
          <ul className="space-y-4">
            {briefs.map((b) => (
              <li key={b.id} className="rounded-lg bg-stone-50 p-3 dark:bg-stone-950/50">
                <div className="mb-1 flex items-center justify-between gap-2">
                  <span className="text-sm font-medium">{b.title}</span>
                  <CopyButton text={b.recommendedAction} className={btnSecondary} />
                </div>
                <pre className="whitespace-pre-wrap text-sm text-stone-700 dark:text-stone-300">{b.recommendedAction}</pre>
                <p className="mt-1 text-xs text-stone-500">Inference from public discussions, {timeAgo(b.createdAt)}.</p>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}

async function DirectoriesTab({ orgId, productId, canEdit }: { orgId: number; productId: number; canEdit: boolean }) {
  const db = await getDb();
  const rows = await db
    .select()
    .from(listingTargets)
    .where(and(eq(listingTargets.organizationId, orgId), eq(listingTargets.productId, productId), ne(listingTargets.status, "dismissed")))
    .orderBy(listingTargets.name);
  return (
    <Card>
      <CardTitle action={canEdit ? <RunButton productId={productId} task="directories" label="Find directories" /> : undefined}>Directories and lists</CardTitle>
      <Callout tone="teal" title="Reference only: Aura does not submit these">
        Directory sites need an account and a person, and most forbid automated submissions, so Aura does not use them. The listing copy below is ready if you ever choose to submit one; Aura&apos;s own growth runs through connected accounts and articles. Costs are as published on each site.
      </Callout>
      <div className="mt-4 space-y-4">
        {rows.length === 0 && <Empty>No targets yet. Run the directory search.</Empty>}
        {rows.map((t) => (
          <article key={t.id} className="rounded-lg border border-stone-200 p-4 dark:border-stone-800">
            <div className="flex flex-wrap items-center gap-2">
              <a href={t.url} {...ext} className="inline-flex items-center gap-1 font-medium underline">
                {t.name} <ExternalLink className="size-3.5" aria-hidden /><span className="sr-only">(opens in a new tab)</span>
              </a>
              <Pill tone={t.cost === "free" ? "green" : t.cost === "paid" ? "red" : "grey"}>{t.cost === "paid" ? "PAID" : t.cost}</Pill>
              <Pill tone="grey">{t.kind.replace("_", " ")}</Pill>
              <Pill tone={t.status === "listed" ? "green" : "grey"}>{t.status}</Pill>
            </div>
            <p className="mt-2 text-sm text-stone-700 dark:text-stone-300">{t.requirements}</p>
            {t.notes && <p className="mt-1 text-xs text-stone-500">{t.notes}</p>}
            {t.draft && (
              <div className="mt-3 rounded-lg bg-stone-50 p-3 dark:bg-stone-950/50">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-xs font-semibold uppercase tracking-wide text-stone-500">Draft listing (product facts only)</span>
                  <CopyButton text={t.draft} className={btnSecondary} />
                </div>
                <pre className="whitespace-pre-wrap text-sm">{t.draft}</pre>
              </div>
            )}
            {t.listingUrl && (
              <p className="mt-2 text-sm">
                Your listing: <a href={t.listingUrl} {...ext} className="underline">{t.listingUrl}</a>
              </p>
            )}
            {canEdit && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                {(t.status === "ready" || t.status === "candidate") && <StatusButton action={setListingStatus} id={t.id} status="submitted" label="I submitted it" />}
                {t.status === "submitted" && (
                  <form action={setListingStatus} className="flex flex-wrap items-center gap-2">
                    <input type="hidden" name="id" value={t.id} />
                    <input type="hidden" name="status" value="listed" />
                    <label className="sr-only" htmlFor={`lu-${t.id}`}>Listing URL</label>
                    <input id={`lu-${t.id}`} name="listingUrl" type="url" required placeholder="https://... (your live listing)" className={`${input} w-72`} />
                    <SubmitButton className={btnPrimary}>Mark listed</SubmitButton>
                  </form>
                )}
                {t.status === "submitted" && <StatusButton action={setListingStatus} id={t.id} status="rejected" label="Rejected" />}
                <StatusButton action={setListingStatus} id={t.id} status="dismissed" label="Dismiss" />
              </div>
            )}
          </article>
        ))}
      </div>
    </Card>
  );
}

async function CommunityTab({ orgId, productId, canEdit }: { orgId: number; productId: number; canEdit: boolean }) {
  const db = await getDb();
  const rows = await db
    .select()
    .from(findings)
    .where(and(eq(findings.organizationId, orgId), eq(findings.productId, productId), eq(findings.category, "community"), eq(findings.status, "new")))
    .orderBy(desc(findings.sourceDate))
    .limit(30);
  return (
    <Card>
      <CardTitle action={canEdit ? <RunButton productId={productId} task="community" label="Find questions" /> : undefined}>Community questions</CardTitle>
      <Callout tone="teal" title="Aura answers these in its own articles">
        These are real, recent public questions your product may genuinely answer. Aura never replies in other people&apos;s communities (their rules forbid automated promotion). Instead the content engine writes an article answering each question, verifies it and publishes it on your site and connected blogs (DEV, Hashnode, WordPress), so people with the same question find it in search. Dismiss a question to leave it out.
      </Callout>
      <div className="mt-4 space-y-4">
        {rows.length === 0 && <Empty>No suggestions yet. Run the search to look for recent questions.</Empty>}
        {rows.map((f) => (
          <article key={f.id} className="rounded-lg border border-stone-200 p-4 dark:border-stone-800">
            <div className="flex flex-wrap items-center gap-2 text-xs text-stone-500">
              <span>{f.sourceDate ? f.sourceDate.toISOString().slice(0, 10) : "date unknown"}</span>
              <span>Relevance {f.confidence}%</span>
            </div>
            {f.quote && <blockquote className="mt-2 border-l-4 border-stone-300 pl-3 text-sm italic dark:border-stone-700">{f.quote}</blockquote>}
            <div className="mt-3 rounded-lg bg-stone-50 p-3 dark:bg-stone-950/50">
              <div className="mb-1 flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wide text-stone-500">Suggested answer</span>
                <CopyButton text={f.recommendedAction} className={btnSecondary} />
              </div>
              <p className="whitespace-pre-wrap text-sm">{f.recommendedAction}</p>
            </div>
            <p className="mt-2 whitespace-pre-wrap text-xs text-stone-600 dark:text-stone-400">{f.detail}</p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {f.sourceUrl && (
                <a href={f.sourceUrl} {...ext} className={btnSecondary}>
                  Open discussion <ExternalLink className="size-4" aria-hidden /><span className="sr-only">(opens in a new tab)</span>
                </a>
              )}
              {canEdit && <StatusButton action={setCommunityStatus} id={f.id} status="dismissed" label="Dismiss" />}
            </div>
          </article>
        ))}
      </div>
    </Card>
  );
}
