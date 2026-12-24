import { and, desc, eq } from "drizzle-orm";
import { Trash2 } from "lucide-react";
import type { Metadata } from "next";
import { addKnowledgeManual, deleteKnowledge } from "@/app/(app)/control/actions";
import { ConfirmButton, SubmitButton } from "@/components/client";
import { KnowledgePill, ProductPills, parseId, timeAgo } from "@/components/cc";
import { Card, CardTitle, Empty, PageHeader, btnDanger, btnPrimary, input, label } from "@/components/ui";
import { getDb } from "@/db";
import { KNOWLEDGE_KINDS, knowledge, products } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";

export const metadata: Metadata = { title: "Intelligence" };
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

export default async function IntelligencePage({ searchParams }: { searchParams: Promise<{ product?: string }> }) {
  const { organization: org, role } = await requireSession();
  const productId = parseId((await searchParams).product);
  const canEdit = hasRole(role, "editor");
  const db = await getDb();

  const [productList, items] = await Promise.all([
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
      <PageHeader title="Intelligence" subtitle="What Aura knows about your products and markets, and how far each item can be trusted." />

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

      <ProductPills basePath="/intelligence" list={productList} selected={productId} />

      {items.length === 0 ? (
        <Empty>Nothing is recorded yet. Run Market Intelligence from the Agents page, or add what you know below.</Empty>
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
                          <span className="font-medium text-stone-900 dark:text-stone-50">{k.title}</span>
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
