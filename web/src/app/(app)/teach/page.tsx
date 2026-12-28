import { desc, eq } from "drizzle-orm";
import { BookOpen, Check, FileText, Link2, MessageSquareText, PlaySquare, ThumbsDown, ThumbsUp, Trash2, Type, Video } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { ConfirmButton, SubmitButton } from "@/components/client";
import { Card, CardTitle, Empty, PageHeader, btnDanger, btnGhost, btnPrimary, btnSecondary, formatDateTime, input, label } from "@/components/ui";
import { getDb } from "@/db";
import { playbookItems, products, teachSources, type PlaybookItem, type TeachSource, type TeachSourceType } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { MAX_POINT_CHARS } from "@/server/teach/playbook";
import { addPlaybookRule, approveAllPending, approvePlaybookItem, deletePlaybookItem, deleteTeachSource, retryTeachSource, updatePlaybookItem } from "./actions";
import { AutoRefresh } from "./AutoRefresh";
import { TeachMaterial } from "./TeachMaterial";

export const metadata = { title: "Teach Aura" };

const SOURCE_ICON: Record<TeachSourceType, typeof FileText> = { file: BookOpen, article: Link2, youtube: PlaySquare, video: Video, text: Type };
const SOURCE_LABEL: Record<TeachSourceType, string> = { file: "Book or document", article: "Article", youtube: "YouTube video", video: "Video or audio", text: "Pasted text" };
const VIA: Record<string, string> = { talk: "Said in Talk to the CMO", user: "Added here", material: "Learned from material", example: "Marked on a post" };

export default async function TeachPage() {
  const { organization, role } = await requireSession();
  const canEdit = hasRole(role, "editor");
  const db = await getDb();
  const [productList, items, sources] = await Promise.all([
    db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, organization.id)).orderBy(products.name),
    db.select().from(playbookItems).where(eq(playbookItems.organizationId, organization.id)).orderBy(desc(playbookItems.createdAt)).limit(500),
    db.select().from(teachSources).where(eq(teachSources.organizationId, organization.id)).orderBy(desc(teachSources.createdAt)).limit(50),
  ]);
  const productName = new Map(productList.map((p) => [p.id, p.name]));
  const sourceById = new Map(sources.map((s) => [s.id, s]));
  const pending = items.filter((i) => i.status === "pending");
  const approved = items.filter((i) => i.status === "approved");
  const rules = approved.filter((i) => i.kind === "rule");
  const principles = approved.filter((i) => i.kind === "principle");
  const likes = approved.filter((i) => i.kind === "like");
  const dislikes = approved.filter((i) => i.kind === "dislike");
  const busy = sources.some((s) => s.status === "queued" || s.status === "reading");
  const scope = (i: { productId: number | null }) => (i.productId ? (productName.get(i.productId) ?? "One product") : "All products");

  // Waiting points, grouped by the material they came from.
  const pendingGroups = new Map<number | null, PlaybookItem[]>();
  for (const p of pending) pendingGroups.set(p.sourceId, [...(pendingGroups.get(p.sourceId) ?? []), p]);

  return (
    <>
      <AutoRefresh active={busy} />
      <PageHeader
        title="Teach Aura"
        subtitle="Teach your AI marketing team how you want things done. Every agent reads this playbook before it plans, writes or reviews."
      />

      <div className="mb-6 grid gap-3 md:grid-cols-3">
        <HowTo icon={<MessageSquareText className="size-5" aria-hidden />} title="Tell it">
          In <Link href="/talk" className="font-medium text-teal-700 underline dark:text-teal-400">Talk to the CMO</Link>, start with
          &ldquo;remember:&rdquo;, for example &ldquo;remember: we never use discounts in headlines&rdquo;.
        </HowTo>
        <HowTo icon={<BookOpen className="size-5" aria-hidden />} title="Show it material">
          Books, articles and videos. Aura pulls out the marketing lessons and you approve each one.
        </HowTo>
        <HowTo icon={<ThumbsUp className="size-5" aria-hidden />} title="Show it examples">
          On <Link href="/content" className="font-medium text-teal-700 underline dark:text-teal-400">Content</Link>, press &ldquo;More like this&rdquo; or
          &ldquo;Never like this&rdquo; on a post.
        </HowTo>
      </div>

      {pending.length > 0 && (
        <Card className="mb-6 border-teal-300 dark:border-teal-800">
          <CardTitle
            action={
              canEdit && (
                <form action={approveAllPending.bind(null, null)}>
                  <SubmitButton className={btnPrimary} pendingText="Approving…">
                    <Check className="size-4" aria-hidden /> Approve all {pending.length}
                  </SubmitButton>
                </form>
              )
            }
          >
            Waiting for your approval
          </CardTitle>
          <p className="mb-4 text-sm text-stone-600 dark:text-stone-400">
            Aura learned these points. Approve the ones you agree with; delete the rest. Only approved points are used.
          </p>
          <div className="space-y-5">
            {[...pendingGroups.entries()].map(([sourceId, group]) => {
              const source = sourceId != null ? sourceById.get(sourceId) : undefined;
              return (
                <div key={sourceId ?? "none"}>
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-medium text-stone-800 dark:text-stone-200">
                      From {source ? sourceTitle(source) : "your material"} · {group.length} point{group.length === 1 ? "" : "s"}
                    </h3>
                    {canEdit && sourceId != null && pendingGroups.size > 1 && (
                      <form action={approveAllPending.bind(null, sourceId)}>
                        <SubmitButton className={btnGhost}>Approve these {group.length}</SubmitButton>
                      </form>
                    )}
                  </div>
                  <ul className="divide-y divide-stone-100 rounded-lg border border-stone-200 dark:divide-stone-800 dark:border-stone-800">
                    {group.map((p) => (
                      <li key={p.id} className="flex flex-wrap items-start gap-3 p-3">
                        <div className="min-w-0 flex-1">
                          <p className="text-sm text-stone-900 dark:text-stone-100">{p.text}</p>
                          {p.detail && <p className="mt-1 text-xs text-stone-500 dark:text-stone-400">{p.detail}</p>}
                        </div>
                        {canEdit && (
                          <div className="flex items-center gap-1">
                            <form action={approvePlaybookItem.bind(null, p.id)}>
                              <SubmitButton className={btnSecondary}>
                                <Check className="size-4" aria-hidden /> Approve
                              </SubmitButton>
                            </form>
                            <form action={deletePlaybookItem.bind(null, p.id)}>
                              <SubmitButton className={btnDanger} title="Delete this point">
                                <Trash2 className="size-4" aria-hidden />
                                <span className="sr-only">Delete</span>
                              </SubmitButton>
                            </form>
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        </Card>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardTitle>Rules · {rules.length}</CardTitle>
          <p className="mb-3 text-sm text-stone-600 dark:text-stone-400">Things every agent must always follow.</p>
          {canEdit && (
            <form action={addPlaybookRule} className="mb-4 space-y-2">
              <label htmlFor="rule-text" className={label}>
                Teach a rule
              </label>
              <textarea
                id="rule-text"
                name="text"
                required
                minLength={3}
                maxLength={MAX_POINT_CHARS}
                rows={2}
                placeholder="e.g. Our customers are small clinic owners. Never use discounts in headlines."
                className={input}
              />
              <div className="flex flex-wrap items-center gap-2">
                <ScopeSelect id="rule-product" products={productList} />
                <SubmitButton className={btnPrimary} pendingText="Saving…">
                  Save rule
                </SubmitButton>
              </div>
            </form>
          )}
          {rules.length === 0 ? <Empty>No rules yet.</Empty> : <PointList items={rules} canEdit={canEdit} scope={scope} sourceById={sourceById} />}
        </Card>

        <Card>
          <CardTitle>Marketing playbook · {principles.length}</CardTitle>
          <p className="mb-3 text-sm text-stone-600 dark:text-stone-400">Principles you approved from books, articles and videos.</p>
          {principles.length === 0 ? (
            <Empty>Nothing yet. Add material below and approve what Aura learns.</Empty>
          ) : (
            <PointList items={principles} canEdit={canEdit} scope={scope} sourceById={sourceById} />
          )}
        </Card>
      </div>

      <Card className="mt-6">
        <CardTitle>Teach from material</CardTitle>
        <TeachMaterial products={productList} canEdit={canEdit} />
        {sources.length > 0 && (
          <ul className="mt-5 divide-y divide-stone-100 rounded-lg border border-stone-200 dark:divide-stone-800 dark:border-stone-800">
            {sources.map((s) => {
              const Icon = SOURCE_ICON[s.type] ?? FileText;
              return (
                <li key={s.id} className="flex flex-wrap items-center gap-3 p-3 text-sm">
                  <Icon className="size-4 shrink-0 text-stone-500" aria-hidden />
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-stone-900 dark:text-stone-100">{sourceTitle(s)}</p>
                    <p className="text-xs text-stone-500 dark:text-stone-400">
                      {SOURCE_LABEL[s.type]} · {scope(s)} · {formatDateTime(s.createdAt)}
                      {s.chars > 0 && ` · read ${s.chars.toLocaleString("en")} characters`}
                    </p>
                    {s.status === "failed" && s.error && <p className="mt-1 text-xs text-red-700 dark:text-red-400">{s.error}</p>}
                  </div>
                  <SourceStatus source={s} />
                  {canEdit && s.status === "failed" && (
                    <form action={retryTeachSource.bind(null, s.id)}>
                      <SubmitButton className={btnGhost} pendingText="Starting…">
                        Try again
                      </SubmitButton>
                    </form>
                  )}
                  {canEdit && (
                    <form action={deleteTeachSource.bind(null, s.id)}>
                      <ConfirmButton className={btnDanger} message="Remove this material? Points you already approved stay in the playbook.">
                        <Trash2 className="size-4" aria-hidden />
                        <span className="sr-only">Remove</span>
                      </ConfirmButton>
                    </form>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <Examples title="More like this" icon={<ThumbsUp className="size-4" aria-hidden />} items={likes} canEdit={canEdit}>
          Aura copies the tone, structure and length of these posts (the 3 newest are used).
        </Examples>
        <Examples title="Never like this" icon={<ThumbsDown className="size-4" aria-hidden />} items={dislikes} canEdit={canEdit}>
          Aura avoids writing like these posts (the 3 newest are used).
        </Examples>
      </div>
    </>
  );
}

function sourceTitle(s: TeachSource): string {
  return s.title || s.fileName || s.url || `Material #${s.id}`;
}

function HowTo({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <div className="flex gap-3 rounded-xl border border-stone-200 bg-white p-4 text-sm dark:border-stone-800 dark:bg-stone-900">
      <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-teal-50 text-teal-700 dark:bg-teal-950 dark:text-teal-300">{icon}</span>
      <div>
        <p className="font-medium text-stone-900 dark:text-stone-100">{title}</p>
        <p className="mt-0.5 text-stone-600 dark:text-stone-400">{children}</p>
      </div>
    </div>
  );
}

function ScopeSelect({ id, products }: { id: string; products: { id: number; name: string }[] }) {
  return (
    <>
      <label htmlFor={id} className="sr-only">
        Applies to
      </label>
      <select id={id} name="productId" defaultValue="" className={`${input} w-auto py-1.5`}>
        <option value="">All products</option>
        {products.map((p) => (
          <option key={p.id} value={p.id}>
            Only {p.name}
          </option>
        ))}
      </select>
    </>
  );
}

function PointList({
  items,
  canEdit,
  scope,
  sourceById,
}: {
  items: PlaybookItem[];
  canEdit: boolean;
  scope: (i: { productId: number | null }) => string;
  sourceById: Map<number, TeachSource>;
}) {
  return (
    <ul className="divide-y divide-stone-100 dark:divide-stone-800">
      {items.map((i) => {
        const source = i.sourceId != null ? sourceById.get(i.sourceId) : undefined;
        return (
          <li key={i.id} className="py-2.5">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <p className="text-sm text-stone-900 dark:text-stone-100">{i.text}</p>
                {i.detail && <p className="mt-0.5 text-xs text-stone-500 dark:text-stone-400">{i.detail}</p>}
                <p className="mt-1 text-xs text-stone-400">
                  {scope(i)} · {source ? `From ${sourceTitle(source)}` : (VIA[i.createdBy] ?? "Added")}
                </p>
              </div>
              {canEdit && (
                <form action={deletePlaybookItem.bind(null, i.id)}>
                  <ConfirmButton className={btnDanger} message="Remove this from the playbook?">
                    <Trash2 className="size-4" aria-hidden />
                    <span className="sr-only">Remove</span>
                  </ConfirmButton>
                </form>
              )}
            </div>
            {canEdit && (
              <details className="mt-1">
                <summary className="cursor-pointer text-xs font-medium text-teal-700 dark:text-teal-400">Edit</summary>
                <form action={updatePlaybookItem.bind(null, i.id)} className="mt-2 space-y-2">
                  <label htmlFor={`edit-${i.id}`} className="sr-only">
                    Text
                  </label>
                  <textarea id={`edit-${i.id}`} name="text" defaultValue={i.text} required minLength={3} maxLength={MAX_POINT_CHARS} rows={2} className={input} />
                  <SubmitButton className={btnSecondary} pendingText="Saving…">
                    Save
                  </SubmitButton>
                </form>
              </details>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function SourceStatus({ source }: { source: TeachSource }) {
  const styles: Record<string, string> = {
    queued: "bg-stone-100 text-stone-700 dark:bg-stone-800 dark:text-stone-300",
    reading: "bg-teal-100 text-teal-800 dark:bg-teal-950 dark:text-teal-300",
    ready: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
    failed: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
  };
  const text =
    source.status === "queued"
      ? "Waiting"
      : source.status === "reading"
        ? "Reading…"
        : source.status === "ready"
          ? `${source.pointCount} point${source.pointCount === 1 ? "" : "s"} learned`
          : "Could not read";
  return <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${styles[source.status] ?? styles.queued}`}>{text}</span>;
}

function Examples({ title, icon, items, canEdit, children }: { title: string; icon: ReactNode; items: PlaybookItem[]; canEdit: boolean; children: ReactNode }) {
  return (
    <Card>
      <CardTitle>
        <span className="inline-flex items-center gap-1.5">
          {icon} {title} · {items.length}
        </span>
      </CardTitle>
      <p className="mb-3 text-sm text-stone-600 dark:text-stone-400">{children}</p>
      {items.length === 0 ? (
        <Empty>
          No posts marked yet. Mark posts on the <Link href="/content" className="font-medium text-teal-700 underline dark:text-teal-400">Content</Link> page.
        </Empty>
      ) : (
        <ul className="space-y-2">
          {items.map((i) => (
            <li key={i.id} className="flex items-start gap-2 rounded-lg bg-stone-50 p-3 dark:bg-stone-800/50">
              <div className="min-w-0 flex-1">
                <p className="line-clamp-4 whitespace-pre-wrap text-sm text-stone-800 dark:text-stone-200">{i.text}</p>
                <p className="mt-1 text-xs text-stone-400">
                  {i.detail} · {formatDateTime(i.createdAt)}
                </p>
              </div>
              {canEdit && (
                <form action={deletePlaybookItem.bind(null, i.id)}>
                  <SubmitButton className={btnGhost} title="Stop using this example">
                    <Trash2 className="size-4" aria-hidden />
                    <span className="sr-only">Remove</span>
                  </SubmitButton>
                </form>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
