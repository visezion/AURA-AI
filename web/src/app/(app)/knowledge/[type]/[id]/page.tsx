import { and, eq, or } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Card, CardTitle, Empty, PageHeader } from "@/components/ui";
import { getDb } from "@/db";
import { entityLinks } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { ENTITY_LABELS, entityTitle, isEntityType, loadEntity, resolveTitles } from "../../entities";

export const metadata: Metadata = { title: "Knowledge record" };
export const dynamic = "force-dynamic";

const HIDDEN = new Set(["id", "organizationId"]);

function show(v: unknown): string {
  if (v === null || v === undefined || v === "") return "";
  if (v instanceof Date) return v.toISOString().slice(0, 16).replace("T", " ");
  if (typeof v === "object") return JSON.stringify(v, null, 2);
  return String(v);
}

function hrefFor(type: string, id: number): string | null {
  if (isEntityType(type)) return `/knowledge/${type}/${id}`;
  if (type === "product") return `/products/${id}`;
  return null;
}

export default async function EntityPage({ params }: { params: Promise<{ type: string; id: string }> }) {
  const { type, id: idParam } = await params;
  const { organization: org } = await requireSession();
  const id = /^\d+$/.test(idParam) ? Number(idParam) : NaN;
  if (!isEntityType(type) || !Number.isSafeInteger(id)) notFound();
  const db = await getDb();
  const row = await loadEntity(db, org.id, type, id);
  if (!row) notFound();

  const links = await db
    .select()
    .from(entityLinks)
    .where(
      and(
        eq(entityLinks.organizationId, org.id),
        or(and(eq(entityLinks.fromType, type), eq(entityLinks.fromId, id)), and(eq(entityLinks.toType, type), eq(entityLinks.toId, id))),
      ),
    );
  const outgoing = links.filter((l) => l.fromType === type && l.fromId === id);
  const incoming = links.filter((l) => l.toType === type && l.toId === id && !(l.fromType === type && l.fromId === id));
  const titles = await resolveTitles(db, org.id, [
    ...outgoing.map((l) => ({ type: l.toType, id: l.toId })),
    ...incoming.map((l) => ({ type: l.fromType, id: l.fromId })),
  ]);

  const Related = ({ t, rid, relation }: { t: string; rid: number; relation: string }) => {
    const title = titles.get(`${t}:${rid}`);
    const href = hrefFor(t, rid);
    return (
      <li className="flex flex-wrap items-center gap-2 py-2 text-sm">
        <span className="rounded-full bg-stone-100 px-2 py-0.5 text-xs font-medium text-stone-700 dark:bg-stone-800 dark:text-stone-300">{relation}</span>
        <span className="text-xs text-stone-500">{isEntityType(t) ? ENTITY_LABELS[t].singular : t}</span>
        {href && title ? (
          <Link href={href} className="font-medium hover:underline">{title}</Link>
        ) : (
          <span className="text-stone-600 dark:text-stone-400">{title ?? `#${rid} (no longer exists)`}</span>
        )}
      </li>
    );
  };

  const fields = Object.entries(row).filter(([k, v]) => !HIDDEN.has(k) && show(v) !== "");

  return (
    <>
      <PageHeader
        title={entityTitle(type, row)}
        subtitle={`${ENTITY_LABELS[type].singular} #${id}`}
        action={
          <div className="flex gap-3 text-sm">
            <Link href="/knowledge" className="text-teal-700 underline dark:text-teal-400">Knowledge Center</Link>
            <Link href={ENTITY_LABELS[type].page} className="text-teal-700 underline dark:text-teal-400">Open {ENTITY_LABELS[type].plural.toLowerCase()} page</Link>
          </div>
        }
      />
      <div className="grid gap-5 lg:grid-cols-2">
        <Card>
          <CardTitle>Record</CardTitle>
          <dl className="space-y-3 text-sm">
            {fields.map(([k, v]) => (
              <div key={k}>
                <dt className="text-xs font-medium uppercase tracking-wide text-stone-500">{k.replace(/([A-Z])/g, " $1")}</dt>
                <dd className="mt-0.5 whitespace-pre-wrap break-words text-stone-800 dark:text-stone-200">{show(v)}</dd>
              </div>
            ))}
          </dl>
        </Card>
        <div className="space-y-5">
          <Card>
            <CardTitle>Points to ({outgoing.length})</CardTitle>
            {outgoing.length === 0 ? (
              <Empty>This record does not link to anything yet. Links are added as agents connect findings, opportunities and strategies.</Empty>
            ) : (
              <ul className="divide-y divide-stone-100 dark:divide-stone-800">
                {outgoing.map((l) => <Related key={l.id} t={l.toType} rid={l.toId} relation={l.relation} />)}
              </ul>
            )}
          </Card>
          <Card>
            <CardTitle>Referenced by ({incoming.length})</CardTitle>
            {incoming.length === 0 ? (
              <Empty>Nothing links to this record yet.</Empty>
            ) : (
              <ul className="divide-y divide-stone-100 dark:divide-stone-800">
                {incoming.map((l) => <Related key={l.id} t={l.fromType} rid={l.fromId} relation={l.relation} />)}
              </ul>
            )}
          </Card>
        </div>
      </div>
    </>
  );
}
