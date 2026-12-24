import { and, desc, eq, gte, lt } from "drizzle-orm";
import Link from "next/link";
import type { Metadata } from "next";
import { ConfirmButton, SubmitButton } from "@/components/client";
import { Pill, ProductPills, parseId, prettyJson, timeAgo, type Tone } from "@/components/cc";
import { Card, CardTitle, Empty, PageHeader, btnPrimary, btnSecondary, formatDateTime, input } from "@/components/ui";
import { getDb } from "@/db";
import { decisions, products } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { NEEDS_APPROVAL } from "@/server/autonomy/decisions";
import { approveDecision, dismissDecision } from "./actions";

export const metadata: Metadata = { title: "Decisions" };
export const dynamic = "force-dynamic";

const SUBJECT_LINK: Record<string, string> = {
  strategy: "/strategy",
  page: "/publishing",
  campaign: "/campaigns",
  experiment: "/experiments",
  competitor: "/competitors",
  opportunity: "/opportunities",
  business: "/acquisition",
  organization: "/settings/organization",
};

const POLICY_TONE: Record<string, Tone> = { allow: "green", approval: "amber", deny: "red", "n/a": "grey" };
const outcomeTone = (o: string): Tone =>
  o.startsWith("done") ? "green" : o === NEEDS_APPROVAL ? "amber" : o.startsWith("blocked") || o.startsWith("failed") ? "red" : o === "queued" ? "sky" : "grey";

const str = (v: string | string[] | undefined) => (typeof v === "string" ? v : "");
const date = (v: string) => (/^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00Z`) : null);

export default async function DecisionsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const s = await requireSession();
  const sp = await searchParams;
  const db = await getDb();
  const o = s.organization.id;
  const canAct = hasRole(s.role, "editor");
  const productId = parseId(str(sp.product));
  const category = str(sp.category);
  const actor = str(sp.actor);
  const from = date(str(sp.from));
  const to = date(str(sp.to));

  const conds = [eq(decisions.organizationId, o)];
  if (productId) conds.push(eq(decisions.productId, productId));
  if (category) conds.push(eq(decisions.category, category));
  if (actor) conds.push(eq(decisions.actor, actor));
  if (from) conds.push(gte(decisions.createdAt, from));
  if (to) conds.push(lt(decisions.createdAt, new Date(to.getTime() + 86_400_000)));

  const [rows, waiting, cats, actors, prods] = await Promise.all([
    db.select().from(decisions).where(and(...conds)).orderBy(desc(decisions.createdAt), desc(decisions.id)).limit(200),
    db.select().from(decisions).where(and(eq(decisions.organizationId, o), eq(decisions.outcome, NEEDS_APPROVAL))).orderBy(desc(decisions.createdAt)).limit(50),
    db.selectDistinct({ v: decisions.category }).from(decisions).where(eq(decisions.organizationId, o)),
    db.selectDistinct({ v: decisions.actor }).from(decisions).where(eq(decisions.organizationId, o)),
    db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, o)).orderBy(products.name),
  ]);
  const productName = new Map(prods.map((p) => [p.id, p.name]));

  const SubjectLink = ({ type, id }: { type: string; id: number | null }) => {
    if (!type) return <span className="text-stone-400">—</span>;
    const href = SUBJECT_LINK[type];
    const label = `${type} #${id ?? ""}`.trim();
    return href ? (
      <Link href={href} className="text-teal-700 underline dark:text-teal-300">
        {label}
      </Link>
    ) : (
      <span>{label}</span>
    );
  };

  return (
    <>
      <PageHeader title="Autonomous Decision Timeline" subtitle="Everything AURA decided on its own, why, what policy said and what happened. Newest first." />

      <Card className="mb-5">
        <CardTitle>Waiting for you ({waiting.length})</CardTitle>
        {waiting.length === 0 ? (
          <Empty>Nothing is waiting for approval.</Empty>
        ) : (
          <ul className="divide-y divide-stone-100 dark:divide-stone-800">
            {waiting.map((d) => (
              <li key={d.id} className="flex flex-wrap items-start justify-between gap-3 py-3 text-sm">
                <div className="min-w-0 flex-1">
                  <p>
                    <code className="text-xs">{d.action}</code> <SubjectLink type={d.subjectType} id={d.subjectId} />{" "}
                    <span className="text-xs text-stone-500">{timeAgo(d.createdAt)}</span>
                  </p>
                  <p className="mt-1 text-stone-600 dark:text-stone-300">{d.rationale}</p>
                </div>
                {canAct && (
                  <div className="flex gap-2">
                    {d.action === "campaign.pause" && (
                      <form action={approveDecision.bind(null, d.id)}>
                        <ConfirmButton className={btnPrimary} message="Pause this campaign?">
                          Approve pause
                        </ConfirmButton>
                      </form>
                    )}
                    <form action={dismissDecision.bind(null, d.id)}>
                      <SubmitButton className={btnSecondary} pendingText="Saving…">
                        Dismiss
                      </SubmitButton>
                    </form>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <ProductPills basePath="/decisions" list={prods} selected={productId} extra={[category && `category=${category}`, actor && `actor=${actor}`].filter(Boolean).join("&")} />
      <form method="get" className="mb-5 flex flex-wrap items-end gap-3 text-sm" aria-label="Filter decisions">
        {productId && <input type="hidden" name="product" value={productId} />}
        <label>
          <span className="mb-1 block text-xs text-stone-500">Category</span>
          <select name="category" defaultValue={category} className={input}>
            <option value="">All</option>
            {cats.map((c) => (
              <option key={c.v} value={c.v}>{c.v.replace(/_/g, " ")}</option>
            ))}
          </select>
        </label>
        <label>
          <span className="mb-1 block text-xs text-stone-500">Actor</span>
          <select name="actor" defaultValue={actor} className={input}>
            <option value="">All</option>
            {actors.map((a) => (
              <option key={a.v} value={a.v}>{a.v}</option>
            ))}
          </select>
        </label>
        <label>
          <span className="mb-1 block text-xs text-stone-500">From</span>
          <input type="date" name="from" defaultValue={str(sp.from)} className={input} />
        </label>
        <label>
          <span className="mb-1 block text-xs text-stone-500">To</span>
          <input type="date" name="to" defaultValue={str(sp.to)} className={input} />
        </label>
        <button type="submit" className={btnSecondary}>Filter</button>
      </form>

      {rows.length === 0 ? (
        <Empty>No decisions match. Decisions appear here when autopilot, the campaign review or an emergency stop acts.</Empty>
      ) : (
        <ol className="space-y-3" aria-label="Decisions, newest first">
          {rows.map((d) => (
            <li key={d.id}>
              <Card>
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium">{d.action}</span>
                  <Pill>{d.category.replace(/_/g, " ")}</Pill>
                  <Pill tone={POLICY_TONE[d.policyDecision] ?? "grey"}>policy: {d.policyDecision || "n/a"}</Pill>
                  <Pill tone={outcomeTone(d.outcome)}>{d.outcome || "—"}</Pill>
                  <span className="ml-auto text-xs text-stone-500" title={formatDateTime(d.createdAt)}>{timeAgo(d.createdAt)}</span>
                </div>
                <p className="mt-2 text-sm text-stone-700 dark:text-stone-300">{d.rationale}</p>
                <p className="mt-1 text-xs text-stone-500">
                  By <code>{d.actor}</code>
                  {d.productId && productName.get(d.productId) ? <> · {productName.get(d.productId)}</> : null}
                  {d.subjectType ? <> · <SubjectLink type={d.subjectType} id={d.subjectId} /></> : null}
                </p>
                {Object.keys(d.inputs).length > 0 && (
                  <details className="mt-2">
                    <summary className="cursor-pointer text-xs text-stone-500">Inputs</summary>
                    <pre className="mt-1 max-h-64 overflow-auto rounded bg-stone-50 p-2 text-xs dark:bg-stone-900">{prettyJson(d.inputs)}</pre>
                  </details>
                )}
              </Card>
            </li>
          ))}
        </ol>
      )}
    </>
  );
}
