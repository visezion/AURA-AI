import { and, desc, eq } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { SubmitButton } from "@/components/client";
import { Callout, Pill, parseId, pillLink, tableCls, tableWrap, td, th, timeAgo } from "@/components/cc";
import { Card, CardTitle, Empty, PageHeader, btnDanger, btnGhost, btnPrimary, btnSecondary, input, label } from "@/components/ui";
import { getDb } from "@/db";
import { PAGE_STATUSES, pages, products, type Page, type PageStatus } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { brokenLinkCounts } from "@/server/publishing/maintenance";
import { connectorsForTargets } from "@/server/publishing/publish";
import { pageMarkdown, safeHtml } from "@/server/publishing/text";
import { approveAndPublish, archivePage, editPage, queuePublishingTask, verifyPageAction } from "./actions";

export const metadata: Metadata = { title: "Publishing Studio" };
export const dynamic = "force-dynamic";

const TONE: Record<PageStatus, "grey" | "teal" | "amber" | "red" | "green"> = { draft: "grey", review: "amber", approved: "teal", published: "green", archived: "grey", rejected: "red" };
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

function QueueButton({ productId, task, text }: { productId: number; task: string; text: string }) {
  return (
    <form action={queuePublishingTask}>
      <input type="hidden" name="productId" value={productId} />
      <input type="hidden" name="task" value={task} />
      <SubmitButton className={btnSecondary} pendingText="Queuing...">
        {text}
      </SubmitButton>
    </form>
  );
}

export default async function PublishingPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { organization: org, role } = await requireSession();
  const canEdit = hasRole(role, "admin");
  const sp = await searchParams;
  const db = await getDb();
  const productList = await db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, org.id)).orderBy(products.name);
  const product = productList.find((p) => p.id === parseId(one(sp.product))) ?? productList[0];
  const header = <PageHeader title="Publishing Studio" subtitle="Pages AURA writes are fact-checked, checked for originality, quality and compliance, and only then offered for publishing." />;
  if (!product) {
    return (
      <>
        {header}
        <Empty>Add a product first.</Empty>
      </>
    );
  }
  const status = PAGE_STATUSES.find((s) => s === one(sp.status));
  const all = await db.select().from(pages).where(and(eq(pages.organizationId, org.id), eq(pages.productId, product.id))).orderBy(desc(pages.updatedAt));
  const counts = new Map<string, number>();
  for (const p of all) counts.set(p.status, (counts.get(p.status) ?? 0) + 1);
  const list = status ? all.filter((p) => p.status === status) : all.filter((p) => p.status !== "archived");
  const broken = await brokenLinkCounts(db, org.id, all.map((p) => p.id));
  const selected = all.find((p) => p.id === parseId(one(sp.page)));
  const targets = canEdit ? await connectorsForTargets(db, org.id) : [];
  const q = (extra: Record<string, string | number | undefined>) => {
    const u = new URLSearchParams({ product: String(product.id) });
    for (const [k, v] of Object.entries(extra)) if (v !== undefined) u.set(k, String(v));
    return `/publishing?${u}`;
  };

  return (
    <>
      {header}
      <nav aria-label="Product" className="mb-4 flex flex-wrap gap-2">
        {productList.map((p) => (
          <Link key={p.id} href={`/publishing?product=${p.id}`} className={pillLink(p.id === product.id)} aria-current={p.id === product.id ? "page" : undefined}>
            {p.name}
          </Link>
        ))}
      </nav>
      {canEdit && (
        <div className="mb-5 flex flex-wrap gap-2">
          <QueueButton productId={product.id} task="content" text="Write SEO content" />
          <QueueButton productId={product.id} task="landing" text="Create landing pages" />
          <QueueButton productId={product.id} task="site_maintenance" text="Check freshness and links" />
          <Link href="/seo" className={btnGhost}>
            SEO Intelligence Center
          </Link>
        </div>
      )}
      <nav aria-label="Status" className="mb-4 flex flex-wrap gap-2">
        <Link href={q({})} className={pillLink(!status)}>
          Open ({all.filter((p) => p.status !== "archived").length})
        </Link>
        {PAGE_STATUSES.map((s) => (
          <Link key={s} href={q({ status: s })} className={pillLink(status === s)}>
            {s} ({counts.get(s) ?? 0})
          </Link>
        ))}
      </nav>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <Card>
          <CardTitle>Pages</CardTitle>
          {list.length === 0 ? (
            <Empty>No pages here yet. Press &quot;Write SEO content&quot; or &quot;Create landing pages&quot;. AURA writes only when it has facts and evidence to base a page on.</Empty>
          ) : (
            <div className={tableWrap}>
              <table className={tableCls}>
                <thead>
                  <tr>
                    <th className={th}>Page</th>
                    <th className={th}>Status</th>
                    <th className={th}>Checks</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100 dark:divide-stone-800">
                  {list.map((p) => (
                    <tr key={p.id} className={p.id === selected?.id ? "bg-teal-50/50 dark:bg-teal-950/20" : ""}>
                      <td className={td}>
                        <Link href={q({ status, page: p.id })} className="font-medium text-teal-800 hover:underline dark:text-teal-300">
                          {p.title}
                        </Link>
                        <div className="text-xs text-stone-500">
                          {p.kind} · {p.target} · {timeAgo(p.updatedAt)}
                        </div>
                      </td>
                      <td className={td}>
                        <Pill tone={TONE[p.status]}>{p.status}</Pill>
                      </td>
                      <td className={td}>
                        {p.verification ? <Pill tone={p.verification.passed ? "green" : "red"}>{p.verification.passed ? "passed" : "failed"}</Pill> : <Pill>not run</Pill>}
                        {(broken.get(p.id) ?? 0) > 0 && <Pill tone="red">{broken.get(p.id)} broken link(s)</Pill>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        {selected ? <Detail page={selected} canEdit={canEdit} targets={targets} brokenCount={broken.get(selected.id) ?? 0} /> : <Card><Empty>Select a page to preview it and see its verification report.</Empty></Card>}
      </div>
    </>
  );
}

function Report({ page }: { page: Page }) {
  const v = page.verification;
  if (!v) return <p className="text-sm text-stone-600 dark:text-stone-400">Not verified yet. Run the checks before publishing.</p>;
  const li = (items: string[]) => (items.length ? <ul className="ml-4 list-disc text-sm">{items.map((i) => <li key={i}>{i}</li>)}</ul> : <p className="text-sm text-emerald-700 dark:text-emerald-400">No issues.</p>);
  return (
    <div className="space-y-4">
      <p className="text-sm">
        <Pill tone={v.passed ? "green" : "red"}>{v.passed ? "Verification passed" : "Verification failed: not publishable"}</Pill> <span className="text-stone-500">checked {timeAgo(new Date(v.checkedAt))}</span>
      </p>
      <section>
        <h4 className="text-sm font-semibold">Facts ({v.facts.length} claims)</h4>
        {v.facts.length === 0 ? (
          <p className="text-sm text-stone-500">No claims were extracted.</p>
        ) : (
          <div className={tableWrap}>
            <table className={tableCls}>
              <tbody className="divide-y divide-stone-100 dark:divide-stone-800">
                {v.facts.map((f, i) => (
                  <tr key={i}>
                    <td className={td}>{f.claim}</td>
                    <td className={td}>
                      <Pill tone={f.status === "supported" ? "green" : f.status === "removed" ? "amber" : "red"}>{f.status}</Pill>
                    </td>
                    <td className={`${td} text-xs text-stone-500`}>{f.source}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section>
        <h4 className="text-sm font-semibold">Originality</h4>
        <p className="text-sm">
          Largest overlap with a source: {v.originality.maxOverlapPct}% (limit 15%) <Pill tone={v.originality.passed ? "green" : "red"}>{v.originality.passed ? "ok" : "too similar"}</Pill>
          <span className="block text-xs text-stone-500">{v.originality.against}</span>
        </p>
      </section>
      <section>
        <h4 className="text-sm font-semibold">
          Quality ({v.quality.words} words, {v.quality.headings} headings)
        </h4>
        {li(v.quality.issues)}
      </section>
      <section>
        <h4 className="text-sm font-semibold">Compliance</h4>
        {li(v.compliance.issues)}
      </section>
    </div>
  );
}

function Detail({ page, canEdit, targets, brokenCount }: { page: Page; canEdit: boolean; targets: { id: number; kind: string; name: string; accountLabel: string }[]; brokenCount: number }) {
  const published = page.status === "published";
  const open = page.status !== "archived" && page.status !== "rejected";
  return (
    <Card>
      <CardTitle>{page.title}</CardTitle>
      <p className="mb-3 text-sm text-stone-600 dark:text-stone-400">
        {page.kind} · /{page.slug} · <Pill tone={TONE[page.status]}>{page.status}</Pill> {page.keyword && <>· keyword &quot;{page.keyword}&quot;</>}
        {page.publishedUrl && (
          <>
            {" "}
            ·{" "}
            <a className="text-teal-700 underline" href={page.publishedUrl} target="_blank" rel="noopener noreferrer">
              live address
            </a>
          </>
        )}
      </p>
      {published && page.freshUntil && <p className="mb-2 text-xs text-stone-500">Fresh until {page.freshUntil.toISOString().slice(0, 10)}.{brokenCount > 0 && ` ${brokenCount} broken outbound link(s) flagged.`}</p>}
      <h3 className="mb-1 text-sm font-semibold">Preview</h3>
      <p className="mb-2 text-xs text-stone-500">{page.metaDescription}</p>
      <article className="prose-sm mb-5 max-h-96 overflow-auto rounded-lg border border-stone-200 p-4 text-sm leading-6 dark:border-stone-800 [&_a]:text-teal-700 [&_h2]:mt-4 [&_h2]:text-base [&_h2]:font-semibold [&_h3]:mt-3 [&_h3]:font-semibold [&_li]:ml-5 [&_li]:list-disc [&_p]:my-2" dangerouslySetInnerHTML={{ __html: safeHtml(pageMarkdown(page)) }} />
      <h3 className="mb-2 text-sm font-semibold">Verification report</h3>
      <Report page={page} />
      {canEdit && open && (
        <div className="mt-5 space-y-4 border-t border-stone-200 pt-4 dark:border-stone-800">
          <div className="flex flex-wrap items-end gap-3">
            <form action={verifyPageAction}>
              <input type="hidden" name="id" value={page.id} />
              <SubmitButton className={btnSecondary} pendingText="Checking...">
                Run verification
              </SubmitButton>
            </form>
            <form action={archivePage}>
              <input type="hidden" name="id" value={page.id} />
              <SubmitButton className={btnDanger}>Archive</SubmitButton>
            </form>
            <Link href={`/publishing/export?page=${page.id}`} className={btnGhost}>
              Download HTML
            </Link>
          </div>
          {page.verification?.passed ? (
            <form action={approveAndPublish} className="flex flex-wrap items-end gap-3">
              <input type="hidden" name="id" value={page.id} />
              <div>
                <label className={label} htmlFor="target">
                  {published ? "Publish the update to" : "Approve and publish to"}
                </label>
                <select id="target" name="target" className={input} defaultValue={page.target === "aura" || !page.connectorId ? page.target : `${page.target}:${page.connectorId}`}>
                  <option value="aura">AURA-hosted page</option>
                  {targets.map((t) => (
                    <option key={t.id} value={`${t.kind}:${t.id}`}>
                      {t.kind} - {t.name}
                      {t.accountLabel ? ` (${t.accountLabel})` : ""}
                    </option>
                  ))}
                  <option value="static">Static export (download)</option>
                </select>
              </div>
              <SubmitButton className={btnPrimary} pendingText="Publishing...">
                {published ? "Publish update" : "Approve & publish"}
              </SubmitButton>
            </form>
          ) : (
            <Callout tone="amber" title="Cannot be published yet">
              Only pages that pass every check can be approved. Edit the page to fix the issues above; it is verified again after saving.
            </Callout>
          )}
          <form action={editPage} className="space-y-3">
            <input type="hidden" name="id" value={page.id} />
            <h3 className="text-sm font-semibold">Edit (verified again after saving)</h3>
            <div>
              <label className={label} htmlFor="title">Title</label>
              <input id="title" name="title" className={input} defaultValue={page.title} maxLength={120} required />
            </div>
            <div>
              <label className={label} htmlFor="meta">Meta description (160 characters at most)</label>
              <input id="meta" name="metaDescription" className={input} defaultValue={page.metaDescription} maxLength={160} />
            </div>
            {page.kind !== "landing" && (
              <div>
                <label className={label} htmlFor="body">Body (Markdown)</label>
                <textarea id="body" name="body" className={`${input} h-60 font-mono text-xs`} defaultValue={page.body} />
              </div>
            )}
            <SubmitButton className={btnSecondary} pendingText="Saving and checking...">
              Save and verify again
            </SubmitButton>
          </form>
        </div>
      )}
    </Card>
  );
}
