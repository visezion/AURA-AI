import { and, desc, eq } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { SubmitButton } from "@/components/client";
import { Card, Empty, PageHeader, btnGhost, btnPrimary, btnSecondary, formatDate, input, label } from "@/components/ui";
import { getDb } from "@/db";
import { opportunities, products, strategies } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { strategyProgress } from "@/server/kpi";
import { hasRole } from "@/server/auth-core";
import { changeStrategy } from "./actions";

export const metadata: Metadata = { title: "Strategy Studio" };
export const dynamic = "force-dynamic";

const STATUS_STYLE: Record<string, string> = {
  draft: "bg-stone-100 text-stone-800 dark:bg-stone-800 dark:text-stone-200",
  approved: "bg-teal-100 text-teal-900 dark:bg-teal-950 dark:text-teal-200",
  active: "bg-teal-700 text-white",
  completed: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200",
  retired: "bg-stone-200 text-stone-600 dark:bg-stone-800 dark:text-stone-400",
};

function Field({ name, children }: { name: string; children: React.ReactNode }) {
  if (!children) return null;
  return (
    <div>
      <dt className="font-medium">{name}</dt>
      <dd className="whitespace-pre-line text-stone-600 dark:text-stone-300">{children}</dd>
    </div>
  );
}

export default async function StrategyPage({ searchParams }: { searchParams: Promise<{ product?: string; id?: string }> }) {
  const s = await requireSession();
  const sp = await searchParams;
  const db = await getDb();
  const orgId = s.organization.id;
  const productList = await db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, orgId)).orderBy(products.name);
  const selected = productList.find((p) => String(p.id) === sp.product) ?? productList[0];
  const list = selected
    ? await db
        .select({ strategy: strategies, opportunityTitle: opportunities.title })
        .from(strategies)
        .leftJoin(opportunities, eq(opportunities.id, strategies.opportunityId))
        .where(and(eq(strategies.organizationId, orgId), eq(strategies.productId, selected.id)))
        .orderBy(desc(strategies.createdAt))
        .limit(30)
    : [];
  const current = list.find((r) => String(r.strategy.id) === sp.id) ?? list[0];
  const canAdmin = hasRole(s.role, "admin");
  const canEdit = hasRole(s.role, "editor");
  const st = current?.strategy;
  const progress = st && st.kpis.length ? await strategyProgress(db, orgId, st.id) : [];

  return (
    <>
      <PageHeader title="Strategy Studio" subtitle="Strategies drafted from your opportunities. An approved strategy is a plan: posts still go through the normal content and approval pipeline." />
      {productList.length === 0 ? (
        <Empty>Add a product first.</Empty>
      ) : (
        <div className="space-y-6">
          <Card>
            <form method="get" className="flex items-end gap-2">
              <div>
                <label htmlFor="st-product" className={label}>
                  Product
                </label>
                <select id="st-product" name="product" defaultValue={selected?.id} className={input}>
                  {productList.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
              <button type="submit" className={btnSecondary}>
                Show
              </button>
              <Link href={`/opportunities?product=${selected?.id}`} className={btnGhost}>
                Opportunities
              </Link>
            </form>
          </Card>

          {list.length === 0 ? (
            <Empty>No strategies yet. Open an opportunity and choose “Draft strategy”.</Empty>
          ) : (
            <div className="grid gap-6 lg:grid-cols-[18rem_1fr]">
              <nav aria-label="Strategies" className="space-y-2">
                {list.map(({ strategy }) => (
                  <Link
                    key={strategy.id}
                    href={`/strategy?product=${selected!.id}&id=${strategy.id}`}
                    aria-current={strategy.id === st?.id ? "page" : undefined}
                    className={`block rounded-lg border p-3 text-sm ${strategy.id === st?.id ? "border-teal-600 bg-teal-50/50 dark:bg-teal-950/30" : "border-stone-200 dark:border-stone-800"}`}
                  >
                    <span className="block font-medium">{strategy.title}</span>
                    <span className="mt-1 flex items-center gap-2 text-xs text-stone-500">
                      <span className={`rounded-full px-2 py-0.5 font-medium ${STATUS_STYLE[strategy.status]}`}>{strategy.status}</span>
                      {formatDate(strategy.createdAt)}
                    </span>
                  </Link>
                ))}
              </nav>

              {st && (
                <Card>
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <h2 className="text-lg font-semibold">{st.title}</h2>
                      {current?.opportunityTitle && <p className="text-xs text-stone-500">For opportunity: {current.opportunityTitle}</p>}
                    </div>
                    <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${STATUS_STYLE[st.status]}`}>{st.status}</span>
                  </div>
                  {(st.status === "approved" || st.status === "active") && (
                    <p role="note" className="mt-3 rounded-lg bg-teal-50 px-3 py-2 text-sm text-teal-900 dark:bg-teal-950 dark:text-teal-200">
                      This is an approved plan. Carrying it out still goes through the normal content and approval pipeline; nothing is posted or spent automatically because of it.
                    </p>
                  )}
                  {st.status === "draft" && (
                    <p role="note" className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200">
                      Draft: written by AI from research findings. Review it before approving.
                    </p>
                  )}

                  <dl className="mt-4 space-y-3 text-sm">
                    <Field name="Objective">{st.objective}</Field>
                    <Field name="Audience">{st.audience}</Field>
                    <Field name="Positioning">{st.positioning}</Field>
                    <div>
                      <dt className="font-medium">Channels (budget {st.budgetMicros ? `$${(st.budgetMicros / 1_000_000).toFixed(2)}` : "$0"})</dt>
                      <dd>
                        <ul className="mt-1 space-y-1 text-stone-600 dark:text-stone-300">
                          {st.channels.map((c, i) => (
                            <li key={i}>
                              <strong>{c.channel.replaceAll("_", " ")}</strong> ({c.cost ?? "$0"}) — {c.why}
                            </li>
                          ))}
                        </ul>
                      </dd>
                    </div>
                    {st.contentPlan.length > 0 && (
                      <div>
                        <dt className="font-medium">Content plan</dt>
                        <dd>
                          <ul className="mt-1 list-disc space-y-1 pl-5 text-stone-600 dark:text-stone-300">
                            {st.contentPlan.map((c, i) => (
                              <li key={i}>
                                {String(c.type ?? "")}: {String(c.title ?? "")} {c.channel ? <em>({String(c.channel).replaceAll("_", " ")})</em> : null}
                                {c.angle ? ` — ${String(c.angle)}` : ""}
                              </li>
                            ))}
                          </ul>
                        </dd>
                      </div>
                    )}
                    <Field name="Schedule">{st.schedule}</Field>
                    {st.kpis.length > 0 && (
                      <div>
                        <dt className="font-medium">KPIs (targets are estimates; actuals are measured)</dt>
                        <dd>
                          <ul className="mt-1 space-y-2 text-stone-600 dark:text-stone-300">
                            {progress.map((k, i) => (
                              <li key={i}>
                                <span className="font-medium text-stone-800 dark:text-stone-100">{k.metric}</span>: target {k.target}
                                {k.actual === null ? <span> · actual not measurable yet</span> : <span> · actual {Number(k.actual.toFixed(2))} {k.unit}</span>}
                                {k.onTrack === false && <span className="ml-2 rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-800 dark:bg-red-950 dark:text-red-300">off track</span>}
                                {k.onTrack === true && <span className="ml-2 rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">on track</span>}
                                <span className="block text-xs text-stone-500">{k.note}</span>
                              </li>
                            ))}
                          </ul>
                        </dd>
                      </div>
                    )}
                    <Field name="Expected outcomes (estimate)">{st.expectedOutcomes}</Field>
                    <Field name="Risks">{st.risks}</Field>
                    <Field name="Validation criteria">{st.validationCriteria}</Field>
                  </dl>

                  {canEdit && (
                    <div className="mt-5 flex flex-wrap gap-2">
                      {st.status === "draft" && canAdmin && (
                        <form action={changeStrategy.bind(null, st.id, "approve")}>
                          <SubmitButton className={btnPrimary}>Approve plan</SubmitButton>
                        </form>
                      )}
                      {st.status === "approved" && canAdmin && (
                        <form action={changeStrategy.bind(null, st.id, "activate")}>
                          <SubmitButton className={btnPrimary}>Activate</SubmitButton>
                        </form>
                      )}
                      {st.status === "active" && (
                        <form action={changeStrategy.bind(null, st.id, "complete")}>
                          <SubmitButton className={btnSecondary}>Mark completed</SubmitButton>
                        </form>
                      )}
                      {st.status !== "retired" && (
                        <form action={changeStrategy.bind(null, st.id, "retire")}>
                          <SubmitButton className={btnGhost}>Retire</SubmitButton>
                        </form>
                      )}
                    </div>
                  )}
                </Card>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}
