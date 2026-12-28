import { and, desc, eq } from "drizzle-orm";
import { Trash2 } from "lucide-react";
import type { Metadata } from "next";
import { addKnowledgeManual, deleteKnowledge } from "@/app/(app)/control/actions";
import { ConfirmButton, SubmitButton } from "@/components/client";
import { KnowledgePill, ProductPills, parseId, timeAgo } from "@/components/cc";
import Link from "next/link";
import { ENTITY_LABELS, ENTITY_TYPES, countsByType, searchAll, type Hit } from "./entities";
import { Card, CardTitle, Empty, PageHeader, btnDanger, btnPrimary, input, label } from "@/components/ui";
import { getDb } from "@/db";
import { KNOWLEDGE_KINDS, knowledge, products } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";

export const metadata: Metadata = { title: "Knowledge Center" };
export const dynamic = "force-dynamic";

const GROUPS: { kind: string; title: string }[] = [
  { kind: "fact", title: "Facts" },
  { kind: "audience", title: "Audiences" },
  { kind: "problem", title: "Problems" },
  { kind: "competitor", title: "Competitors" },
  { kind: "trend", title: "Trends" },
  { kind: "opportunity", title: "Opportunities" },
  { kind: "positioning", title: "Positioning" },
  { kind: "brand", title: "Brand" },
  { kind: "lesson", title: "Lessons" },
  { kind: "source", title: "Sources" },
];

export default async function KnowledgePage({ searchParams }: { searchParams: Promise<{ product?: string; q?: string }> }) {
  const { organization: org, role } = await requireSession();
  const sp = await searchParams;
  const productId = parseId(sp.product);
  const q = (sp.q ?? "").trim().slice(0, 200);
  const canEdit = hasRole(role, "editor");
  const db = await getDb();

  const [counts, hits, productList, items] = await Promise.all([
    countsByType(db, org.id, productId),
    q ? searchAll(db, org.id, q, productId) : Promise.resolve([] as Hit[]),
    db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, org.id)).orderBy(products.name),
    db
      .select()
      .from(knowledge)
      .where(and(eq(knowledge.organizationId, org.id), productId ? eq(knowledge.productId, productId) : undefined))
      .orderBy(desc(knowledge.confidence), desc(knowledge.createdAt)),
  ]);
  const now = Date.now();

  return (
    <>
      <PageHeader title="Knowledge Center" subtitle="Everything Aura knows: facts, findings, competitors, opportunities, strategies and keywords, and how far each can be trusted." />

      <Card className="mb-6">
        <form action="/knowledge" className="flex flex-wrap gap-2" role="search">
          {productId ? <input type="hidden" name="product" value={productId} /> : null}
          <label htmlFor="kq" className="sr-only">Search the knowledge base</label>
          <input id="kq" name="q" defaultValue={q} placeholder="Search knowledge, findings, competitors, opportunities, strategies, keywords" className={`${input} flex-1`} />
          <button type="submit" className={btnPrimary}>Search</button>
        </form>
        <ul className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
          {ENTITY_TYPES.map((t) => (
            <li key={t} className="rounded-lg border border-stone-200 p-3 dark:border-stone-800">
              <p className="text-xs text-stone-500 dark:text-stone-400">{ENTITY_LABELS[t].plural}</p>
              <p className="mt-1 text-xl font-semibold text-stone-900 dark:text-stone-50">{counts[t]}</p>
            </li>
          ))}
        </ul>
      </Card>

      {q && (
        <Card className="mb-6">
          <CardTitle>{hits.length} {hits.length === 1 ? "result" : "results"} for “{q}”</CardTitle>
          {hits.length === 0 ? (
            <Empty>Nothing matches. Run research from Market Radar or add what you know below.</Empty>
          ) : (
            <ul className="divide-y divide-stone-100 dark:divide-stone-800">
              {hits.map((h) => (
                <li key={`${h.type}-${h.id}`} className="py-2.5 text-sm">
                  <Link href={`/knowledge/${h.type}/${h.id}`} className="font-medium text-stone-900 hover:underline dark:text-stone-50">{h.title}</Link>
                  <span className="ml-2 text-xs text-stone-500">{ENTITY_LABELS[h.type].singular} · {h.meta}</span>
                  {h.snippet && <p className="mt-0.5 text-stone-600 dark:text-stone-400">{h.snippet}</p>}
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}

      <Card className="mb-6">
        <CardTitle>How to read this</CardTitle>
        <ul className="grid gap-2 text-sm sm:grid-cols-3">
          <li className="rounded-lg border-l-4 border-emerald-500 bg-emerald-50 p-3 dark:bg-emerald-950/40">
            <KnowledgePill status="verified" />
            <p className="mt-1">Backed by a cited source. Safe to state as fact in public content.</p>
          </li>
          <li className="rounded-lg border-l-4 border-amber-500 bg-amber-50 p-3 dark:bg-amber-950/40">
            <KnowledgePill status="assumption" />
            <p className="mt-1">Plausible but unconfirmed. Never stated as fact. Verify before relying on it.</p>
          </li>
          <li className="rounded-lg border-l-4 border-violet-500 bg-violet-50 p-3 dark:bg-violet-950/40">
            <KnowledgePill status="recommendation" />
            <p className="mt-1">Advice from an AI agent. A suggestion, not evidence.</p>
          </li>
        </ul>
        <p className="mt-2 text-xs text-stone-500">Items marked <KnowledgePill status="unknown" /> have no recorded status.</p>
      </Card>

      <ProductPills basePath="/knowledge" extra={q ? `q=${encodeURIComponent(q)}` : ""} list={productList} selected={productId} />

      {items.length === 0 ? (
        <Empty>No knowledge items yet. Run market research from <Link href="/market" className="underline">Market Radar</Link>, or add what you know below.</Empty>
      ) : (
        <div className="space-y-6">
          {GROUPS.map(({ kind, title }) => {
            const rows = items.filter((k) => k.kind === kind);
            if (!rows.length) return null;
            return (
              <Card key={kind}>
                <CardTitle>{title} ({rows.length})</CardTitle>
                <ul className="space-y-3">
                  {rows.map((k) => {
                    const expired = k.expiresAt && k.expiresAt.getTime() < now;
                    const border =
                      k.status === "verified" ? "border-emerald-500" : k.status === "assumption" ? "border-amber-500" : k.status === "recommendation" ? "border-violet-500" : "border-stone-300";
                    return (
                      <li key={k.id} className={`rounded-lg border-l-4 ${border} bg-stone-50 p-3 dark:bg-stone-950/50`}>
                        <div className="flex flex-wrap items-center gap-2">
                          <KnowledgePill status={k.status} />
                          <Link href={`/knowledge/knowledge/${k.id}`} className="font-medium text-stone-900 hover:underline dark:text-stone-50">{k.title}</Link>
                          {expired && <span className="text-xs font-medium text-red-700 dark:text-red-400">expired</span>}
                          {canEdit && (
                            <form action={deleteKnowledge.bind(null, k.id)} className="ml-auto">
                              <ConfirmButton className={btnDanger} message="Delete this item?">
                                <Trash2 className="size-4" aria-hidden /> <span className="sr-only">Delete {k.title}</span>
                              </ConfirmButton>
                            </form>
                          )}
                        </div>
                        {k.content && k.content !== k.title && <p className="mt-1 whitespace-pre-wrap text-sm text-stone-700 dark:text-stone-300">{k.content}</p>}
                        <p className="mt-1 text-xs text-stone-500">
                          Confidence {k.confidence}% · by {k.createdBy} · {timeAgo(k.createdAt)}
                          {k.expiresAt ? ` · ${expired ? "expired" : "expires"} ${timeAgo(k.expiresAt)}` : ""}
                          {k.sourceUrl && (
                            <>
                              {" "}· <a href={k.sourceUrl} target="_blank" rel="noopener noreferrer nofollow" className="underline">source</a>
                            </>
                          )}
                          {!k.sourceUrl && k.status === "verified" ? " · no source link recorded" : ""}
                        </p>
                      </li>
                    );
                  })}
                </ul>
              </Card>
            );
          })}
        </div>
      )}

      {canEdit && productList.length > 0 && (
        <Card className="mt-6">
          <CardTitle>Add what you know</CardTitle>
          <p className="mb-3 text-sm text-stone-600 dark:text-stone-400">
            Facts about your product and customers; every AI writer reads them. For rules on how to write, use{" "}
            <Link href="/teach" className="font-medium text-teal-700 underline dark:text-teal-400">Teach Aura</Link>.
          </p>
          <form action={addKnowledgeManual} className="grid gap-3 md:grid-cols-2">
            <div>
              <label htmlFor="k-product" className={label}>Product</label>
              <select id="k-product" name="productId" className={input} defaultValue={productId ?? productList[0].id}>
                {productList.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="k-kind" className={label}>Type</label>
              <select id="k-kind" name="kind" className={input} defaultValue="fact">
                {KNOWLEDGE_KINDS.map((k) => (
                  <option key={k} value={k}>{k}</option>
                ))}
              </select>
            </div>
            <div className="md:col-span-2">
              <label htmlFor="k-title" className={label}>Title</label>
              <input id="k-title" name="title" required maxLength={300} className={input} />
            </div>
            <div className="md:col-span-2">
              <label htmlFor="k-content" className={label}>Details</label>
              <textarea id="k-content" name="content" rows={3} maxLength={8000} className={input} />
            </div>
            <div>
              <label htmlFor="k-status" className={label}>Status</label>
              <select id="k-status" name="status" className={input} defaultValue="assumption">
                <option value="assumption">Assumption (unconfirmed)</option>
                <option value="verified">Verified (needs a source link)</option>
              </select>
            </div>
            <div>
              <label htmlFor="k-source" className={label}>Source link</label>
              <input id="k-source" name="sourceUrl" type="url" placeholder="https://" className={input} />
            </div>
            <div className="md:col-span-2">
              <SubmitButton className={btnPrimary} pendingText="Adding…">Add to intelligence</SubmitButton>
            </div>
          </form>
        </Card>
      )}
    </>
  );
}
