import { and, eq, inArray } from "drizzle-orm";
import type { Metadata } from "next";
import { Callout, Pill, parseId, timeAgo, type Tone } from "@/components/cc";
import { SubmitButton } from "@/components/client";
import { Card, CardTitle, Empty, PageHeader, btnGhost, btnSecondary } from "@/components/ui";
import { getDb } from "@/db";
import { findings, productSuggestions, products, type ProductSuggestion } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { ProductPicker, ClaimBadge } from "../market/parts";
import { generateSuggestions, setSuggestionStatus } from "./actions";

export const metadata: Metadata = { title: "Product Intelligence" };
export const dynamic = "force-dynamic";

const KINDS: { kind: ProductSuggestion["kind"]; title: string }[] = [
  { kind: "feature", title: "Features" },
  { kind: "improvement", title: "Improvements" },
  { kind: "bug", title: "Bugs" },
  { kind: "docs", title: "Documentation" },
  { kind: "onboarding", title: "Onboarding" },
  { kind: "pricing", title: "Pricing (advice only)" },
  { kind: "positioning", title: "Positioning" },
];
const IMPACT_TONE: Record<string, Tone> = { high: "red", medium: "amber", low: "grey" };
const STATUS_TONE: Record<string, Tone> = { new: "grey", accepted: "teal", rejected: "grey", shipped: "green" };
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function ProductIntelPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { organization: org, role } = await requireSession();
  const sp = await searchParams;
  const canEdit = hasRole(role, "admin");
  const db = await getDb();
  const list = await db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, org.id)).orderBy(products.name);
  if (list.length === 0) {
    return (
      <>
        <PageHeader title="Product Intelligence" subtitle="Suggestions for the product team, drawn from public evidence." />
        <Empty>Add a product first.</Empty>
      </>
    );
  }
  const requested = parseId(one(sp.product));
  const productId = list.find((p) => p.id === requested)?.id ?? list[0]!.id;
  const notice = one(sp.notice);

  const suggestions = await db
    .select()
    .from(productSuggestions)
    .where(and(eq(productSuggestions.organizationId, org.id), eq(productSuggestions.productId, productId)))
    .orderBy(productSuggestions.id);
  const ids = [...new Set(suggestions.flatMap((s) => s.findingIds))];
  const fRows = ids.length ? await db.select().from(findings).where(and(eq(findings.organizationId, org.id), inArray(findings.id, ids))) : [];
  const byId = new Map(fRows.map((f) => [f.id, f]));

  return (
    <>
      <PageHeader
        title="Product Intelligence"
        subtitle="What the evidence suggests your product team could do. Each suggestion cites the findings behind it."
        action={
          <div className="flex flex-wrap gap-2">
            {canEdit && (
              <form action={generateSuggestions.bind(null, productId)}>
                <SubmitButton className={btnSecondary} pendingText="Queuing…">Generate suggestions</SubmitButton>
              </form>
            )}
            <a href={`/product-intel/export?product=${productId}`} className={btnSecondary} download>Export for the product team</a>
          </div>
        }
      />
      <Callout tone="teal" title="A person decides">
        Suggestions never change the product or its code; a person decides. Pricing suggestions are advice only.
      </Callout>
      <div className="mt-4" />
      {notice === "queued" && <p role="status" className="mb-4 rounded-lg border border-teal-300 bg-teal-50 px-3 py-2 text-sm text-teal-900 dark:border-teal-800 dark:bg-teal-950/40 dark:text-teal-100">Queued. Suggestions appear here when the run finishes. It needs market research findings first.</p>}
      {notice === "already" && <p role="status" className="mb-4 rounded-lg border border-stone-300 bg-stone-50 px-3 py-2 text-sm text-stone-700 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-300">That task is already queued for this hour.</p>}
      <ProductPicker base="/product-intel" list={list} selected={productId} />
      {suggestions.length === 0 ? (
        <Empty>No suggestions yet. Run market research, then generate suggestions.</Empty>
      ) : (
        <div className="space-y-6">
          {KINDS.map(({ kind, title }) => {
            const items = suggestions.filter((s) => s.kind === kind);
            if (!items.length) return null;
            return (
              <Card key={kind}>
                <CardTitle>{title}</CardTitle>
                <ul className="space-y-4">
                  {items.map((s) => (
                    <li key={s.id} className="rounded-lg border border-stone-200 bg-stone-50 p-3 dark:border-stone-800 dark:bg-stone-950/50">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-stone-900 dark:text-stone-50">{s.title}</span>
                        <Pill tone={STATUS_TONE[s.status] ?? "grey"}>{s.status}</Pill>
                        <Pill tone={IMPACT_TONE[s.impact] ?? "grey"}>{s.impact} impact</Pill>
                      </div>
                      <p className="mt-2 text-sm"><span className="font-medium">Problem:</span> {s.problem}</p>
                      <p className="mt-1 text-sm"><span className="font-medium">Proposal:</span> {s.proposal}</p>
                      <p className="mt-2 text-xs text-stone-500">
                        Confidence {s.confidence}% · {s.evidenceCount} evidence item(s) · updated {timeAgo(s.updatedAt)}
                      </p>
                      <details className="mt-2">
                        <summary className="cursor-pointer text-sm text-stone-700 dark:text-stone-300">Supporting findings ({s.findingIds.length})</summary>
                        <ul className="mt-2 space-y-2">
                          {s.findingIds.map((fid) => {
                            const f = byId.get(fid);
                            if (!f) return null;
                            return (
                              <li key={fid} className="text-sm">
                                <ClaimBadge claim={f.claimType} /> <span className="font-medium">{f.title}</span>
                                {f.quote && <blockquote className="mt-1 border-l-2 border-stone-300 pl-3 italic text-stone-600 dark:border-stone-600 dark:text-stone-400">&ldquo;{f.quote}&rdquo;</blockquote>}
                                <span className="text-xs text-stone-500">
                                  {" "}
                                  {f.sourceUrl ? <a href={f.sourceUrl} target="_blank" rel="noopener noreferrer nofollow" className="underline">source</a> : "no source link"}
                                </span>
                              </li>
                            );
                          })}
                        </ul>
                      </details>
                      {canEdit && (
                        <div className="mt-2 flex flex-wrap gap-2">
                          {s.status !== "accepted" && <form action={setSuggestionStatus.bind(null, s.id, "accepted")}><button type="submit" className={btnGhost}>Accept</button></form>}
                          {s.status !== "rejected" && <form action={setSuggestionStatus.bind(null, s.id, "rejected")}><button type="submit" className={btnGhost}>Reject</button></form>}
                          {s.status !== "shipped" && <form action={setSuggestionStatus.bind(null, s.id, "shipped")}><button type="submit" className={btnGhost}>Mark shipped</button></form>}
                          {s.status !== "new" && <form action={setSuggestionStatus.bind(null, s.id, "new")}><button type="submit" className={btnGhost}>Reset</button></form>}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </Card>
            );
          })}
        </div>
      )}
    </>
  );
}
