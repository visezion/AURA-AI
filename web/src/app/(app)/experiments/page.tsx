import { and, desc, eq } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { Callout, Pill, parseId, pillLink, usd, type Tone } from "@/components/cc";
import { SubmitButton } from "@/components/client";
import { Card, CardTitle, Empty, PageHeader, btnDanger, btnPrimary, btnSecondary, formatDate, input, label } from "@/components/ui";
import { getDb } from "@/db";
import { CHANNELS, experiments, organizations, products, type Experiment } from "@/db/schema";
import { EXPERIMENT_KINDS, POST_METRICS, planOf, variantsOf, DEFAULT_DURATION_DAYS, isPageKind, type VariantDef } from "@/server/agents/experiments";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { autonomyLabel, autonomyOf, canRunExperiments } from "@/server/policy";
import { cancelExperiment, createExperiment, reviewNow, startExperiment } from "./actions";

export const metadata: Metadata = { title: "Growth Lab · Experiments" };
export const dynamic = "force-dynamic";
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

const STATUS_TONE: Record<Experiment["status"], Tone> = { planned: "grey", running: "teal", concluded: "green", inconclusive: "amber", cancelled: "grey" };

const NOTICES: Record<string, string> = {
  started: "Experiment started. Posts published from now until the end date are assigned to the variants.",
  created: "Experiment created as planned. Start it when you are ready.",
  queued: "Review queued. Results appear here when the run finishes.",
  already_queued: "A review is already queued for this hour.",
};

function describeFilter(f: VariantDef["filter"]): string {
  if (!f) return "no filter";
  const parts = [
    f.angle && `angle: ${f.angle}`,
    f.channel && `channel: ${f.channel}`,
    f.hasLink !== undefined && (f.hasLink ? "with tracked link" : "without link"),
    (f.hourFrom !== undefined || f.hourTo !== undefined) && `hours (UTC) ${f.hourFrom ?? 0}-${f.hourTo ?? 24}`,
  ].filter(Boolean);
  return parts.join(", ") || "no filter";
}

function BaselineLine({ e }: { e: Experiment }) {
  const b = e.baseline as { available?: boolean; value?: number; unit?: string; n?: number; reason?: string; windowDays?: number };
  if (b.available === undefined) return null;
  if (!b.available) return <p className="text-xs text-stone-500">Baseline: {b.reason ?? "no baseline: not enough data"} (have {b.n ?? 0}, need {(b as { needed?: number }).needed ?? "more"}).</p>;
  const v = typeof b.value === "number" ? (String(b.unit).includes("per visit") || String(b.unit).includes("per sent") ? `${(b.value * 100).toFixed(2)}%` : b.value.toFixed(2)) : "n/a";
  return <p className="text-xs text-stone-500">Baseline (last {b.windowDays ?? 28} days, measured before start): {v} {b.unit}, n={b.n}.</p>;
}

function ResultBlock({ e }: { e: Experiment }) {
  const r = e.result as Record<string, unknown>;
  if (r.status === undefined) return <p className="text-sm text-stone-500">No measurement yet. Reviews run with each cycle or via &ldquo;Review now&rdquo;.</p>;
  const st = String(r.status);
  const statusLabel = st === "insufficient_data" ? "Insufficient data" : st === "no_significant_difference" ? "No significant difference" : "Significant difference";
  const tone: Tone = st === "significant" ? "green" : "amber";
  const isRate = r.unit === "rate";
  const num = (v: unknown) => (typeof v === "number" ? (isRate ? `${(v * 100).toFixed(2)}%` : v.toFixed(2)) : "n/a");
  return (
    <div className="space-y-1 text-sm">
      <p className="flex flex-wrap items-center gap-2">
        <Pill tone={tone}>{statusLabel}</Pill>
        {r.final === false && <span className="text-xs text-stone-500">interim, experiment still running</span>}
      </p>
      <p className="text-stone-700 dark:text-stone-300">
        Mean A {num(r.meanA)} (n={String(r.nA)}) · Mean B {num(r.meanB)} (n={String(r.nB)}) · p-value {typeof r.pValue === "number" ? r.pValue.toFixed(4) : "not computed"}
      </p>
      {typeof r.explanation === "string" && <p className="text-stone-600 dark:text-stone-400">{r.explanation}</p>}
      {typeof r.recommendationEvidence === "string" && r.recommendationEvidence && (
        <p className="text-stone-700 dark:text-stone-300">
          Recommendation: <strong>{e.recommendation || "none yet"}</strong>. {r.recommendationEvidence}
        </p>
      )}
      {Number(r.ambiguousPosts) > 0 && <p className="text-xs text-stone-500">{String(r.ambiguousPosts)} post(s) matched both variants and were left out.</p>}
    </div>
  );
}

export default async function ExperimentsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { organization, role } = await requireSession();
  const sp = await searchParams;
  const canEdit = hasRole(role, "admin");
  const db = await getDb();
  const [org] = await db.select().from(organizations).where(eq(organizations.id, organization.id));
  const list = await db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, organization.id)).orderBy(products.name);
  if (list.length === 0 || !org) {
    return (
      <>
        <PageHeader title="Growth Lab · Experiments" subtitle="Small, honest A/B tests on your own posts." />
        <Empty>Add a product first.</Empty>
      </>
    );
  }
  const productId = list.find((p) => p.id === parseId(one(sp.product) ?? undefined))?.id ?? list[0]!.id;
  const rows = await db
    .select()
    .from(experiments)
    .where(and(eq(experiments.organizationId, organization.id), eq(experiments.productId, productId)))
    .orderBy(desc(experiments.createdAt))
    .limit(50);
  const allowed = canRunExperiments(org);
  const error = one(sp.error);
  const notice = NOTICES[one(sp.notice) ?? ""];

  return (
    <>
      <PageHeader
        title="Growth Lab · Experiments"
        subtitle="Compare two ways of posting on real, measured results. A difference is only called real when the test says so; otherwise it stays inconclusive."
        action={
          canEdit ? (
            <form action={reviewNow.bind(null, productId)}>
              <SubmitButton className={btnSecondary} pendingText="Queuing…">
                Review now
              </SubmitButton>
            </form>
          ) : undefined
        }
      />
      {error && (
        <p role="alert" className="mb-4 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-900 dark:border-red-800 dark:bg-red-950/40 dark:text-red-100">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="mb-4 rounded-lg border border-teal-300 bg-teal-50 px-3 py-2 text-sm text-teal-900 dark:border-teal-800 dark:bg-teal-950/40 dark:text-teal-100">
          {notice}
        </p>
      )}
      {list.length > 1 && (
        <nav aria-label="Choose product" className="mb-5 flex flex-wrap gap-2">
          {list.map((p) => (
            <Link key={p.id} href={`/experiments?product=${p.id}`} className={pillLink(p.id === productId)} aria-current={p.id === productId ? "page" : undefined}>
              {p.name}
            </Link>
          ))}
        </nav>
      )}
      {!allowed && (
        <div className="mb-5">
          <Callout tone="amber" title="Experiments are off for now">
            Starting experiments needs autonomy level 4 or higher and an organisation that is not paused or stopped. You are at level {autonomyOf(org)} ({autonomyLabel(autonomyOf(org))}). Existing experiments are still reviewed.
          </Callout>
        </div>
      )}

      <div className="space-y-6">
        {rows.length === 0 ? (
          <Empty>No experiments yet. At autonomy level 4+ AURA proposes one when there is a strategy or enough posts, or create one below.</Empty>
        ) : (
          rows.map((e) => {
            const vs = variantsOf(e);
            const days = planOf(e).durationDays ?? DEFAULT_DURATION_DAYS;
            return (
              <Card key={e.id}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h2 className="text-base font-semibold">{e.hypothesis}</h2>
                    <p className="mt-1 text-xs text-stone-500">
                      {e.kind} experiment · metric: {e.metric} · at least {e.minSamplePerVariant} {isPageKind(e.kind) ? "visits" : e.kind === "outreach" ? "sent messages" : "measured posts"} per variant ·{" "}
                      {e.startAt ? `${formatDate(e.startAt)} to ${formatDate(e.endAt)}` : `${days} days once started`}
                    </p>
                  </div>
                  <Pill tone={STATUS_TONE[e.status]}>{e.status}</Pill>
                </div>
                <div className="mt-2 space-y-1">
                  {e.successCriteria && <p className="text-xs text-stone-500">Success criteria: {e.successCriteria}</p>}
                  <p className="text-xs text-stone-500">Budget: {e.budgetMicros > 0 ? usd(e.budgetMicros) : "$0 (zero-budget)"}</p>
                  <BaselineLine e={e} />
                </div>
                <ul className="mt-3 grid gap-2 sm:grid-cols-2">
                  {vs.map((v) => (
                    <li key={v.key} className="rounded-lg border border-stone-200 bg-stone-50 p-3 text-sm dark:border-stone-800 dark:bg-stone-950/50">
                      <p className="font-medium">{v.key}</p>
                      {v.description && <p className="text-stone-600 dark:text-stone-400">{v.description}</p>}
                      <p className="mt-1 text-xs text-stone-500">
                        {v.pageId
                          ? `Landing page #${v.pageId}`
                          : v.subject !== undefined || v.messageIds
                            ? `Outreach subject starts with: ${v.subject || "(ids)"}`
                            : `Filter: ${describeFilter(v.filter)} · ${v.postIds?.length ?? 0} assigned post(s)`}
                      </p>
                    </li>
                  ))}
                </ul>
                <div className="mt-3">
                  <ResultBlock e={e} />
                  {e.decision && <p className="mt-2 text-sm font-medium">{e.decision}</p>}
                </div>
                {canEdit && (e.status === "planned" || e.status === "running") && (
                  <div className="mt-4 flex flex-wrap gap-2">
                    {e.status === "planned" && allowed && (
                      <form action={startExperiment.bind(null, e.id)}>
                        <SubmitButton className={btnPrimary}>Start experiment</SubmitButton>
                      </form>
                    )}
                    <form action={cancelExperiment.bind(null, e.id)}>
                      <SubmitButton className={btnDanger}>Cancel</SubmitButton>
                    </form>
                  </div>
                )}
              </Card>
            );
          })
        )}

        {canEdit && (
          <Card>
            <CardTitle>Create an experiment</CardTitle>
            <form action={createExperiment.bind(null, productId)} className="space-y-4">
              <div>
                <label htmlFor="ex-h" className={label}>Hypothesis</label>
                <input id="ex-h" name="hypothesis" required minLength={10} maxLength={300} className={input} placeholder="Posts that open with a question get more engagement than statements" />
              </div>
              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label htmlFor="ex-k" className={label}>Kind</label>
                  <select id="ex-k" name="kind" className={input} defaultValue="post">
                    {EXPERIMENT_KINDS.map((k) => (
                      <option key={k} value={k}>{k}</option>
                    ))}
                  </select>
                  <p className="mt-1 text-xs text-stone-500">landing, cta and positioning copy the published landing page into an unpublished variant that must pass verification. Outreach is measured by replies only. Metric and variant filters below apply to post, channel, schedule and segment.</p>
                </div>
                <div>
                  <label htmlFor="ex-m" className={label}>Metric (post-based kinds)</label>
                  <select id="ex-m" name="metric" className={input} defaultValue="engagement">
                    {POST_METRICS.map((m) => (
                      <option key={m} value={m}>{m}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="ex-s" className={label}>Min. per variant (posts, visits or messages)</label>
                  <input id="ex-s" name="minSample" type="number" min={3} max={5000} placeholder="Default by kind" className={input} />
                </div>
                <div>
                  <label htmlFor="ex-d" className={label}>Duration (days)</label>
                  <input id="ex-d" name="durationDays" type="number" min={7} max={60} defaultValue={DEFAULT_DURATION_DAYS} className={input} />
                </div>
                <div>
                  <label htmlFor="ex-sc" className={label}>Success criteria (optional)</label>
                  <input id="ex-sc" name="successCriteria" maxLength={500} className={input} placeholder="Default: B higher than A with p < 0.05" />
                </div>
                <div>
                  <label htmlFor="ex-b" className={label}>Budget (USD)</label>
                  <input id="ex-b" name="budgetUsd" type="number" min={0} step="0.01" defaultValue={0} disabled={org.zeroBudget} className={input} />
                  {org.zeroBudget && <p className="mt-1 text-xs text-stone-500">Zero-budget mode: experiments cost $0.</p>}
                </div>
              </div>
              <div className="grid gap-4 md:grid-cols-2">
                {(["a", "b"] as const).map((p) => (
                  <fieldset key={p} className="space-y-2 rounded-lg border border-stone-200 p-3 dark:border-stone-800">
                    <legend className="px-1 text-sm font-medium">Variant {p.toUpperCase()}</legend>
                    <div>
                      <label htmlFor={`ex-${p}-key`} className={label}>Name</label>
                      <input id={`ex-${p}-key`} name={`${p}_key`} maxLength={40} className={input} placeholder={p.toUpperCase()} />
                    </div>
                    <div>
                      <label htmlFor={`ex-${p}-desc`} className={label}>Description</label>
                      <input id={`ex-${p}-desc`} name={`${p}_description`} maxLength={200} className={input} />
                    </div>
                    <div>
                      <label htmlFor={`ex-${p}-subject`} className={label}>Outreach: subject starts with</label>
                      <input id={`ex-${p}-subject`} name={`${p}_subject`} maxLength={200} className={input} placeholder="Only for outreach experiments" />
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <div>
                        <label htmlFor={`ex-${p}-angle`} className={label}>Angle</label>
                        <input id={`ex-${p}-angle`} name={`${p}_angle`} maxLength={40} className={input} placeholder="e.g. question" />
                      </div>
                      <div>
                        <label htmlFor={`ex-${p}-channel`} className={label}>Channel</label>
                        <select id={`ex-${p}-channel`} name={`${p}_channel`} className={input} defaultValue="">
                          <option value="">Any</option>
                          {CHANNELS.map((c) => (
                            <option key={c} value={c}>{c}</option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label htmlFor={`ex-${p}-link`} className={label}>Tracked link</label>
                        <select id={`ex-${p}-link`} name={`${p}_hasLink`} className={input} defaultValue="">
                          <option value="">Either</option>
                          <option value="yes">With link</option>
                          <option value="no">Without link</option>
                        </select>
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label htmlFor={`ex-${p}-hf`} className={label}>From hour (UTC)</label>
                          <input id={`ex-${p}-hf`} name={`${p}_hourFrom`} type="number" min={0} max={23} className={input} />
                        </div>
                        <div>
                          <label htmlFor={`ex-${p}-ht`} className={label}>To hour</label>
                          <input id={`ex-${p}-ht`} name={`${p}_hourTo`} type="number" min={1} max={24} className={input} />
                        </div>
                      </div>
                    </div>
                  </fieldset>
                ))}
              </div>
              <SubmitButton className={btnPrimary}>Create experiment</SubmitButton>
            </form>
          </Card>
        )}
      </div>
    </>
  );
}
