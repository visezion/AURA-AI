import { and, desc, eq, inArray } from "drizzle-orm";
import type { Metadata } from "next";
import { setLeadStatusForm, setProspectStatus } from "@/app/(app)/control/actions";
import { SubmitButton } from "@/components/client";
import { KnowledgePill, Pill, ProductPills, StatePill, parseId, timeAgo } from "@/components/cc";
import { Card, CardTitle, Empty, PageHeader, btnSecondary, input } from "@/components/ui";
import { getDb } from "@/db";
import { LEAD_STATUSES, emailMessages, leads, products, prospects, type LeadStatus } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";

export const metadata: Metadata = { title: "Sales pipeline" };
export const dynamic = "force-dynamic";

const COLUMNS: LeadStatus[] = ["new", "qualified", "contacted", "replied", "converted"];

export default async function PipelinePage({ searchParams }: { searchParams: Promise<{ product?: string }> }) {
  const { organization: org, role } = await requireSession();
  const productId = parseId((await searchParams).product);
  const canEdit = hasRole(role, "editor");
  const db = await getDb();
  const o = org.id;

  const [productList, leadRows, prospectRows] = await Promise.all([
    db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, o)).orderBy(products.name),
    db
      .select({ lead: leads, productName: products.name })
      .from(leads)
      .innerJoin(products, eq(products.id, leads.productId))
      .where(and(eq(leads.organizationId, o), productId ? eq(leads.productId, productId) : undefined))
      .orderBy(desc(leads.score), desc(leads.createdAt))
      .limit(300),
    db
      .select({ prospect: prospects, productName: products.name })
      .from(prospects)
      .innerJoin(products, eq(products.id, prospects.productId))
      .where(and(eq(prospects.organizationId, o), productId ? eq(prospects.productId, productId) : undefined))
      .orderBy(desc(prospects.createdAt))
      .limit(100),
  ]);

  const leadIds = leadRows.map((r) => r.lead.id);
  const messages = leadIds.length
    ? await db
        .select()
        .from(emailMessages)
        .where(and(eq(emailMessages.organizationId, o), inArray(emailMessages.leadId, leadIds)))
        .orderBy(desc(emailMessages.createdAt))
    : [];
  const byLead = new Map<number, typeof messages>();
  for (const m of messages) byLead.set(m.leadId, [...(byLead.get(m.leadId) ?? []), m]);

  function LeadCard({ row }: { row: (typeof leadRows)[number] }) {
    const { lead, productName } = row;
    const msgs = byLead.get(lead.id) ?? [];
    return (
      <li className="rounded-lg border border-stone-200 bg-white p-3 text-sm dark:border-stone-800 dark:bg-stone-900">
        <p className="font-medium text-stone-900 dark:text-stone-50">{lead.name || lead.email}</p>
        <p className="break-all text-xs text-stone-500">{lead.name ? lead.email : ""}{lead.company ? ` · ${lead.company}` : ""} · {productName}</p>
        <p className="mt-1 text-xs">
          Score: {lead.score === null ? <span className="text-stone-500">not scored</span> : <strong>{lead.score}</strong>}
        </p>
        {lead.scoreReasons && lead.scoreReasons.length > 0 && (
          <ul className="mt-1 list-disc pl-4 text-xs text-stone-600 dark:text-stone-400">
            {lead.scoreReasons.map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        )}
        <p className="mt-1 text-xs text-stone-500">
          Contacted {lead.contactCount}×{lead.lastContactedAt ? `, last ${timeAgo(lead.lastContactedAt)}` : ""}
          {lead.nextFollowUpAt ? ` · follow-up ${timeAgo(lead.nextFollowUpAt)}` : ""}
        </p>
        {msgs.length > 0 && (
          <details className="mt-1">
            <summary className="cursor-pointer text-xs text-teal-700 dark:text-teal-400">{msgs.length} email{msgs.length === 1 ? "" : "s"}</summary>
            <ul className="mt-1 space-y-1">
              {msgs.map((m) => (
                <li key={m.id} className="text-xs">
                  <StatePill status={m.status} /> {m.kind.replace("_", " ")}: {m.subject}
                  {m.status === "simulated" && <span className="text-violet-700 dark:text-violet-300"> (not actually sent)</span>}
                  {m.error && <span className="block text-red-700 dark:text-red-400">{m.error}</span>}
                </li>
              ))}
            </ul>
          </details>
        )}
        {canEdit && (
          <form action={setLeadStatusForm} className="mt-2 flex gap-1">
            <input type="hidden" name="id" value={lead.id} />
            <label htmlFor={`ls-${lead.id}`} className="sr-only">Status for {lead.email}</label>
            <select id={`ls-${lead.id}`} name="status" defaultValue={lead.status} className={`${input} py-1 text-xs`}>
              {LEAD_STATUSES.map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
            <SubmitButton className={`${btnSecondary} px-2 py-1 text-xs`}>Save</SubmitButton>
          </form>
        )}
      </li>
    );
  }

  const closed = leadRows.filter((r) => r.lead.status === "unsubscribed" || r.lead.status === "disqualified");

  return (
    <>
      <PageHeader title="Sales pipeline" subtitle="Leads who signed up, how they were scored and why, and every email Aura sent or simulated." />
      <ProductPills basePath="/pipeline" list={productList} selected={productId} />

      {leadRows.length === 0 ? (
        <Empty>No leads yet. They appear here when someone signs up on a landing page.</Empty>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-5">
          {COLUMNS.map((status) => {
            const col = leadRows.filter((r) => r.lead.status === status);
            return (
              <section key={status} aria-label={`${status} leads`} className="rounded-xl bg-stone-100 p-3 dark:bg-stone-800/50">
                <h2 className="mb-2 flex items-center justify-between text-xs font-semibold uppercase tracking-wide text-stone-600 dark:text-stone-300">
                  {status} <Pill>{col.length}</Pill>
                </h2>
                {col.length === 0 ? <p className="py-4 text-center text-xs text-stone-500">None</p> : <ul className="space-y-2">{col.map((r) => <LeadCard key={r.lead.id} row={r} />)}</ul>}
              </section>
            );
          })}
        </div>
      )}

      {closed.length > 0 && (
        <details className="mt-4 rounded-xl border border-stone-200 p-3 dark:border-stone-800">
          <summary className="cursor-pointer text-sm font-medium">Unsubscribed and disqualified ({closed.length})</summary>
          <ul className="mt-3 grid gap-2 md:grid-cols-2 xl:grid-cols-3">{closed.map((r) => <LeadCard key={r.lead.id} row={r} />)}</ul>
        </details>
      )}

      <Card className="mt-8">
        <CardTitle>Prospects</CardTitle>
        <p className="-mt-2 mb-4 text-sm text-stone-600 dark:text-stone-400">Suggested by research — not contacted. Verify before outreach.</p>
        {prospectRows.length === 0 ? (
          <Empty>No prospects suggested yet.</Empty>
        ) : (
          <ul className="divide-y divide-stone-100 dark:divide-stone-800">
            {prospectRows.map(({ prospect: p, productName }) => (
              <li key={p.id} className="flex flex-wrap items-start justify-between gap-3 py-3 text-sm">
                <div className="min-w-0 flex-1">
                  <p className="font-medium">
                    {p.name} <Pill>{p.kind}</Pill> <KnowledgePill status={p.evidenceStatus} /> <StatePill status={p.status} />
                  </p>
                  {p.reason && <p className="text-stone-600 dark:text-stone-400">{p.reason}</p>}
                  <p className="text-xs text-stone-500">
                    {productName}
                    {p.website && (
                      <>
                        {" "}· <a href={p.website} target="_blank" rel="noopener noreferrer nofollow" className="underline">website</a>
                      </>
                    )}
                    {p.sourceUrl && (
                      <>
                        {" "}· <a href={p.sourceUrl} target="_blank" rel="noopener noreferrer nofollow" className="underline">source</a>
                      </>
                    )}
                  </p>
                </div>
                {canEdit && (
                  <div className="flex gap-2">
                    <form action={setProspectStatus.bind(null, p.id, "verified")}>
                      <SubmitButton className={btnSecondary}>Mark verified</SubmitButton>
                    </form>
                    <form action={setProspectStatus.bind(null, p.id, "rejected")}>
                      <SubmitButton className={btnSecondary}>Reject</SubmitButton>
                    </form>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}
