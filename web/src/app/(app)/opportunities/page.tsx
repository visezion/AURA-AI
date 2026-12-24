import { and, desc, eq, inArray } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { SubmitButton } from "@/components/client";
import { Card, Empty, PageHeader, btnGhost, btnPrimary, btnSecondary, input, label } from "@/components/ui";
import { getDb } from "@/db";
import { OPPORTUNITY_CRITERIA, findings, opportunities, products } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { CRITERION_LABELS } from "@/server/scoring";
import { draftStrategy, scoreOpportunities, setOpportunityStatus } from "./actions";

export const metadata: Metadata = { title: "Opportunity Center" };
export const dynamic = "force-dynamic";

const CLAIM_STYLE: Record<string, string> = {
  fact: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200",
  inference: "bg-sky-100 text-sky-900 dark:bg-sky-950 dark:text-sky-200",
  hypothesis: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200",
};

const usd = (micros: number) => (micros === 0 ? "$0" : `$${(micros / 1_000_000).toFixed(2)}`);

export default async function OpportunitiesPage({ searchParams }: { searchParams: Promise<{ product?: string; show?: string }> }) {
  const s = await requireSession();
  const sp = await searchParams;
  const db = await getDb();
  const orgId = s.organization.id;
  const canEdit = hasRole(s.role, "editor");
  const productList = await db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, orgId)).orderBy(products.name);
  const selected = productList.find((p) => String(p.id) === sp.product) ?? productList[0];
  const showAll = sp.show === "all";

  const rows = selected
    ? await db
        .select()
        .from(opportunities)
        .where(and(eq(opportunities.organizationId, orgId), eq(opportunities.productId, selected.id), ...(showAll ? [] : [inArray(opportunities.status, ["new", "prioritized", "planned"])])))
        .orderBy(desc(opportunities.score))
        .limit(50)
    : [];
  const findingIds = [...new Set(rows.flatMap((r) => r.findingIds))];
  const supporting = findingIds.length
    ? await db
        .select({ id: findings.id, title: findings.title, claimType: findings.claimType, sourceUrl: findings.sourceUrl })
        .from(findings)
        .where(and(eq(findings.organizationId, orgId), inArray(findings.id, findingIds)))
    : [];
  const byId = new Map(supporting.map((f) => [f.id, f]));
  const strategyOk = s.organization.autonomyLevel >= 2;

  return (
    <>
      <PageHeader title="Opportunity Center" subtitle="Ranked growth opportunities built from your research findings. Scores are estimates, not promises." />
      {productList.length === 0 ? (
        <Empty>
          Add a product first.{" "}
          <Link href="/products" className="font-medium text-teal-700 underline dark:text-teal-400">
            Go to products
          </Link>
        </Empty>
      ) : (
        <div className="space-y-6">
          <Card>
            <div className="flex flex-wrap items-end gap-3">
              <form method="get" className="flex items-end gap-2">
                <div>
                  <label htmlFor="op-product" className={label}>
                    Product
                  </label>
                  <select id="op-product" name="product" defaultValue={selected?.id} className={input}>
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
              </form>
              {canEdit && selected && (
                <form action={scoreOpportunities}>
                  <input type="hidden" name="productId" value={selected.id} />
                  <SubmitButton className={btnPrimary} pendingText="Queuing…">
                    Score opportunities
                  </SubmitButton>
                </form>
              )}
              <Link href={`/opportunities?product=${selected?.id}&show=${showAll ? "open" : "all"}`} className={btnGhost}>
                {showAll ? "Hide dismissed and done" : "Show dismissed and done"}
              </Link>
            </div>
            <p className="mt-3 text-xs text-stone-500 dark:text-stone-400">
              Scoring runs in the background using fresh findings. Run market research first if there are none. Weights can be changed in Settings › Organization.
            </p>
          </Card>

          {rows.length === 0 ? (
            <Empty>No opportunities yet. Run market research, then “Score opportunities”.</Empty>
          ) : (
            rows.map((o) => (
              <Card key={o.id}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <h2 className="text-lg font-semibold">{o.title}</h2>
                    <p className="text-xs text-stone-500 dark:text-stone-400">
                      Status: <strong>{o.status}</strong> · Estimated cost: <strong>{usd(o.estimatedCostMicros)}</strong>
                      {o.audience && <> · Audience: {o.audience}</>}
                    </p>
                  </div>
                  <div className="text-right" aria-label={`Score ${o.score} out of 100`}>
                    <p className="text-3xl font-bold tabular-nums text-teal-700 dark:text-teal-300">{o.score}</p>
                    <p className="text-xs text-stone-500">of 100</p>
                  </div>
                </div>
                <p className="mt-3 text-sm">{o.description}</p>

                <div className="mt-4 grid gap-x-8 gap-y-2 sm:grid-cols-2">
                  {OPPORTUNITY_CRITERIA.map((c) => {
                    const sc = o.scores[c];
                    if (!sc) return null;
                    return (
                      <div key={c} title={sc.reason}>
                        <div className="flex justify-between text-xs">
                          <span className="font-medium">{CRITERION_LABELS[c]}</span>
                          <span className="tabular-nums">{sc.value}</span>
                        </div>
                        <div className="h-1.5 rounded-full bg-stone-200 dark:bg-stone-800" role="progressbar" aria-valuenow={sc.value} aria-valuemin={0} aria-valuemax={100} aria-label={CRITERION_LABELS[c]}>
                          <div className="h-1.5 rounded-full bg-teal-600" style={{ width: `${Math.max(0, Math.min(100, sc.value))}%` }} />
                        </div>
                        {sc.reason && <p className="mt-0.5 text-xs text-stone-500 dark:text-stone-400">{sc.reason}</p>}
                      </div>
                    );
                  })}
                </div>

                <dl className="mt-4 space-y-2 text-sm">
                  {o.recommendedStrategy && (
                    <div>
                      <dt className="font-medium">Recommended approach</dt>
                      <dd className="text-stone-600 dark:text-stone-300">{o.recommendedStrategy}</dd>
                    </div>
                  )}
                  {o.expectedOutcomes && (
                    <div>
                      <dt className="font-medium">Expected outcomes (estimate)</dt>
                      <dd className="text-stone-600 dark:text-stone-300">{o.expectedOutcomes}</dd>
                    </div>
                  )}
                  {o.requiredResources && (
                    <div>
                      <dt className="font-medium">Required resources</dt>
                      <dd className="text-stone-600 dark:text-stone-300">{o.requiredResources}</dd>
                    </div>
                  )}
                  {o.executionRequirements && (
                    <div>
                      <dt className="font-medium">Execution requirements</dt>
                      <dd className="text-stone-600 dark:text-stone-300">{o.executionRequirements}</dd>
                    </div>
                  )}
                  {o.risks && (
                    <div>
                      <dt className="font-medium">Risks</dt>
                      <dd className="text-stone-600 dark:text-stone-300">{o.risks}</dd>
                    </div>
                  )}
                  {o.successMetrics.length > 0 && (
                    <div>
                      <dt className="font-medium">Success metrics</dt>
                      <dd className="text-stone-600 dark:text-stone-300">{o.successMetrics.join(" · ")}</dd>
                    </div>
                  )}
                </dl>

                <div className="mt-4">
                  <p className="text-sm font-medium">Supporting findings ({o.findingIds.length})</p>
                  <ul className="mt-1 space-y-1 text-sm">
                    {o.findingIds.map((fid) => {
                      const f = byId.get(fid);
                      if (!f) return null;
                      return (
                        <li key={fid} className="flex flex-wrap items-center gap-2">
                          <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${CLAIM_STYLE[f.claimType] ?? ""}`}>{f.claimType}</span>
                          <span>{f.title}</span>
                          {f.sourceUrl && (
                            <a href={f.sourceUrl} target="_blank" rel="noopener noreferrer" className="text-xs text-teal-700 underline dark:text-teal-400">
                              source
                            </a>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>

                {canEdit && (
                  <div className="mt-4 flex flex-wrap gap-2">
                    {o.status !== "prioritized" && o.status !== "done" && (
                      <form action={setOpportunityStatus.bind(null, o.id, "prioritized")}>
                        <SubmitButton className={btnSecondary}>Prioritize</SubmitButton>
                      </form>
                    )}
                    {o.status !== "done" && (
                      <form action={setOpportunityStatus.bind(null, o.id, "done")}>
                        <SubmitButton className={btnSecondary}>Mark done</SubmitButton>
                      </form>
                    )}
                    {o.status !== "dismissed" ? (
                      <form action={setOpportunityStatus.bind(null, o.id, "dismissed")}>
                        <SubmitButton className={btnGhost}>Dismiss</SubmitButton>
                      </form>
                    ) : (
                      <form action={setOpportunityStatus.bind(null, o.id, "new")}>
                        <SubmitButton className={btnGhost}>Restore</SubmitButton>
                      </form>
                    )}
                    {strategyOk ? (
                      <form action={draftStrategy.bind(null, o.id)}>
                        <SubmitButton className={btnPrimary} pendingText="Queuing…">
                          Draft strategy
                        </SubmitButton>
                      </form>
                    ) : (
                      <span className="self-center text-xs text-stone-500">Raise the autonomy level to 2 to draft strategies.</span>
                    )}
                    {o.status === "planned" && (
                      <Link href="/strategy" className={btnGhost}>
                        View strategies
                      </Link>
                    )}
                  </div>
                )}
              </Card>
            ))
          )}
        </div>
      )}
    </>
  );
}
