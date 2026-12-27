import { and, desc, eq } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { ConfirmButton, SubmitButton } from "@/components/client";
import { Card, CardTitle, Empty, PageHeader, btnDanger, btnGhost, btnPrimary, btnSecondary, formatDateTime, input, label } from "@/components/ui";
import { getDb } from "@/db";
import { businesses, inboundMessages, outreachMessages, products, suppressions, type Business } from "@/db/schema";
import { suggestedReplies } from "@/server/acquisition/inbox";
import { mainText } from "@/server/acquisition/message";
import { CRITERIA, CRITERION_LABELS } from "@/server/acquisition/qualify";
import { computeReadiness } from "@/server/acquisition/readiness";
import { DEFAULT_BLOCKED_COUNTRIES, MAX_DAILY_LIMIT, OUTREACH_CHECKLIST, blockedCountriesOf, dailyLimitOf, settingsOf } from "@/server/acquisition/settings";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import {
  addManualSuppression,
  approveOutreach,
  cancelOutreach,
  deleteSuppression,
  dismissBusiness,
  draftReply,
  editOutreach,
  importResearch,
  markInboundHandled,
  queueAcquisitionTask,
  rejectBusiness,
  saveOutreachSettings,
  sendApprovedNow,
  setBusinessCountry,
  verifyBusiness,
} from "./actions";

export const metadata: Metadata = { title: "Customer Acquisition Center" };
export const dynamic = "force-dynamic";

const TABS = [
  ["businesses", "Businesses"],
  ["outreach", "Outreach"],
  ["inbox", "Inbox"],
  ["suppressions", "Suppressions"],
] as const;

const pill = "inline-flex rounded-full px-2 py-0.5 text-xs font-medium";
const tone = {
  good: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200",
  warn: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200",
  bad: "bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-200",
  neutral: "bg-stone-100 text-stone-700 dark:bg-stone-800 dark:text-stone-300",
};

function Bar({ value }: { value: number }) {
  return (
    <div className="h-1.5 w-full rounded bg-stone-200 dark:bg-stone-800">
      <div className={`h-1.5 rounded ${value >= 60 ? "bg-emerald-600" : value >= 30 ? "bg-amber-500" : "bg-red-500"}`} style={{ width: `${Math.max(2, Math.min(100, value))}%` }} />
    </div>
  );
}

function IdForm({ action, id, children, className }: { action: (f: FormData) => Promise<void>; id: number; children: React.ReactNode; className: string }) {
  return (
    <form action={action}>
      <input type="hidden" name="id" value={id} />
      <SubmitButton className={className}>{children}</SubmitButton>
    </form>
  );
}

function safeHref(url: string): string | null {
  return /^https?:\/\//i.test(url) ? url : null;
}

const SIGNAL_LABEL: Record<string, string> = { hiring: "Hiring", growth: "Growth", launch: "Launch", challenge: "Challenge", technology: "Technology", event: "Event", other: "Signal" };

/** What the deeper research found before the proposal (src/server/acquisition/research.ts). Quotes were verified on the cited page. */
function ProspectResearch({ brief, at }: { brief: NonNullable<Business["brief"]>; at: Date | null }) {
  const quoteLink = (url: string) =>
    safeHref(url) ? (
      <a href={url} target="_blank" rel="noreferrer noopener" className="text-xs text-teal-700 underline dark:text-teal-400">
        {new URL(url).pathname === "/" ? "home" : new URL(url).pathname}
      </a>
    ) : null;
  return (
    <details className="group mt-3 rounded-lg border border-teal-200 bg-teal-50/50 dark:border-teal-900 dark:bg-teal-950/30">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-sm font-medium text-teal-900 dark:text-teal-200 [&::-webkit-details-marker]:hidden">
        <span>
          Prospect research · {brief.pages.length} page{brief.pages.length === 1 ? "" : "s"} read · {brief.signals.length + brief.painPoints.length} verified quote
          {brief.signals.length + brief.painPoints.length === 1 ? "" : "s"}
          {at ? <span className="font-normal text-teal-800/70 dark:text-teal-300/70"> · {formatDateTime(at)}</span> : null}
        </span>
        <span aria-hidden className="text-xs transition-transform group-open:rotate-180">▾</span>
      </summary>
      <div className="space-y-3 border-t border-teal-200 px-3 pb-3 pt-2 text-sm text-stone-700 dark:border-teal-900 dark:text-stone-300">
        <p>{brief.summary}</p>
        {(brief.audience || brief.offerings.length > 0) && (
          <p className="text-xs text-stone-600 dark:text-stone-400">
            {brief.audience && <>Customers: {brief.audience}. </>}
            {brief.offerings.length > 0 && <>Offerings: {brief.offerings.join(" · ")}</>}
          </p>
        )}
        {brief.signals.length > 0 && (
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-stone-500">Signals</p>
            <ul className="mt-1 space-y-1.5">
              {brief.signals.map((s, i) => (
                <li key={i}>
                  <span className={`${pill} ${tone.neutral} mr-1`}>{SIGNAL_LABEL[s.kind] ?? "Signal"}</span>
                  {s.detail} <span className="text-stone-500">— “{s.quote}”</span> {quoteLink(s.url)}
                </li>
              ))}
            </ul>
          </div>
        )}
        {brief.painPoints.length > 0 && (
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-stone-500">Challenges they state</p>
            <ul className="mt-1 space-y-1.5">
              {brief.painPoints.map((p, i) => (
                <li key={i}>
                  {p.point} <span className="text-stone-500">— “{p.quote}”</span> {quoteLink(p.url)}
                </li>
              ))}
            </ul>
          </div>
        )}
        <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[8rem_1fr]">
          <dt className="text-xs font-semibold uppercase tracking-wide text-stone-500">Fit</dt>
          <dd>{brief.fit}</dd>
          <dt className="text-xs font-semibold uppercase tracking-wide text-stone-500">Angle</dt>
          <dd>{brief.angle}</dd>
          <dt className="text-xs font-semibold uppercase tracking-wide text-stone-500">Next step</dt>
          <dd>{brief.nextStep}</dd>
        </dl>
        <p className="text-xs text-stone-500">
          Read:{" "}
          {brief.pages.map((u, i) => (
            <span key={u}>
              {i > 0 && ", "}
              {quoteLink(u) ?? u}
            </span>
          ))}
        </p>
      </div>
    </details>
  );
}

function BusinessCard({ b }: { b: Business }) {
  const href = safeHref(b.contactChannel);
  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="font-semibold text-stone-900 dark:text-stone-100">{b.name}</h3>
          <p className="text-sm text-stone-600 dark:text-stone-400">
            {safeHref(b.website) ? (
              <a href={b.website} target="_blank" rel="noreferrer noopener" className="text-teal-700 underline dark:text-teal-400">
                {b.website.replace(/^https?:\/\//, "")}
              </a>
            ) : (
              b.website
            )}
            {b.industry ? ` · ${b.industry}` : ""} · {b.country || "country unknown"} · found via {b.discoveredBy}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className={`${pill} ${b.score >= 60 ? tone.good : tone.neutral}`}>Score {b.score}</span>
          <span className={`${pill} ${b.verification === "verified" ? tone.good : b.verification === "rejected" ? tone.bad : tone.warn}`}>{b.verification}</span>
          <span className={`${pill} ${tone.neutral}`}>{b.status.replace("_", " ")}</span>
        </div>
      </div>
      {b.requirements && <p className="mt-2 text-sm text-stone-700 dark:text-stone-300">{b.requirements}</p>}
      <div className="mt-3 grid gap-x-6 gap-y-2 sm:grid-cols-3">
        {CRITERIA.map((c) => {
          const q = b.qualification[c];
          return (
            <div key={c} title={q?.reason ?? ""}>
              <div className="flex justify-between text-xs text-stone-500 dark:text-stone-400">
                <span>{CRITERION_LABELS[c]}</span>
                <span>{q?.value ?? 0}</span>
              </div>
              <Bar value={q?.value ?? 0} />
            </div>
          );
        })}
      </div>
      <div className="mt-3 space-y-1.5">
        {b.evidence.length === 0 && <p className="text-sm text-stone-500">No evidence quotes: the score stays low on purpose.</p>}
        {b.evidence.map((e, i) => (
          <blockquote key={i} className="border-l-2 border-stone-300 pl-3 text-sm text-stone-700 dark:border-stone-700 dark:text-stone-300">
            “{e.quote}”{" "}
            {safeHref(e.url) ? (
              <a href={e.url} target="_blank" rel="noreferrer noopener" className="text-xs text-teal-700 underline dark:text-teal-400">
                {e.source}
                {e.date ? ` · ${e.date.slice(0, 10)}` : ""}
              </a>
            ) : (
              <span className="text-xs text-stone-500">{e.source}</span>
            )}
          </blockquote>
        ))}
      </div>
      <p className="mt-3 text-sm text-stone-600 dark:text-stone-400">
        Contact:{" "}
        {b.contactType === "none" ? (
          "no public business contact channel found"
        ) : href ? (
          <a href={href} target="_blank" rel="noreferrer noopener" className="text-teal-700 underline dark:text-teal-400">
            {b.contactType.replace("_", " ")}
          </a>
        ) : (
          <span className="font-mono text-xs">{b.contactChannel}</span>
        )}
        {b.recommendedApproach ? ` · Approach: ${b.recommendedApproach}` : ""}
      </p>
      {b.brief ? (
        <ProspectResearch brief={b.brief} at={b.briefedAt} />
      ) : b.briefedAt ? (
        <p className="mt-3 text-xs text-stone-500">
          Deeper research ran {formatDateTime(b.briefedAt)} but the website gave nothing usable; the proposal uses the evidence above. It is retried after 7 days.
        </p>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {b.verification !== "verified" && b.status !== "dismissed" && (
          <IdForm action={verifyBusiness} id={b.id} className={btnPrimary}>
            Verify
          </IdForm>
        )}
        {b.verification !== "rejected" && (
          <IdForm action={rejectBusiness} id={b.id} className={btnSecondary}>
            Reject
          </IdForm>
        )}
        {b.status !== "dismissed" && (
          <IdForm action={dismissBusiness} id={b.id} className={btnGhost}>
            Dismiss
          </IdForm>
        )}
        <form action={setBusinessCountry} className="ml-auto flex items-center gap-1">
          <input type="hidden" name="id" value={b.id} />
          <input name="country" defaultValue={b.country} maxLength={2} placeholder="US" aria-label="Country code" className={`${input} w-16 uppercase`} />
          <SubmitButton className={btnGhost}>Set country</SubmitButton>
        </form>
      </div>
    </Card>
  );
}

export default async function AcquisitionPage({ searchParams }: { searchParams: Promise<{ tab?: string; product?: string; imported?: string; skipped?: string }> }) {
  const s = await requireSession();
  const sp = await searchParams;
  const db = await getDb();
  const orgId = s.organization.id;
  const tab = TABS.find(([k]) => k === sp.tab)?.[0] ?? "businesses";
  const canAct = hasRole(s.role, "admin");
  const isOwner = hasRole(s.role, "owner");
  const productList = await db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, orgId)).orderBy(products.name);
  const selected = productList.find((p) => String(p.id) === sp.product) ?? productList[0];
  const qs = (t: string) => `/acquisition?tab=${t}${selected ? `&product=${selected.id}` : ""}`;

  return (
    <>
      <PageHeader title="Customer Acquisition Center" subtitle="Find organisations that plausibly need your product from public sources, and contact them only through a compliant, approved process." />
      <nav className="mb-5 flex flex-wrap gap-1 border-b border-stone-200 dark:border-stone-800" aria-label="Sections">
        {TABS.map(([k, name]) => (
          <Link key={k} href={qs(k)} className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${tab === k ? "border-teal-700 text-teal-800 dark:border-teal-400 dark:text-teal-300" : "border-transparent text-stone-600 hover:text-stone-900 dark:text-stone-400"}`}>
            {name}
          </Link>
        ))}
      </nav>
      {productList.length === 0 ? (
        <Empty>Add a product first.</Empty>
      ) : (
        <div className="space-y-5">
          {productList.length > 1 && (
            <form method="get" className="flex items-end gap-2">
              <input type="hidden" name="tab" value={tab} />
              <div>
                <label htmlFor="acq-product" className={label}>
                  Product
                </label>
                <select id="acq-product" name="product" defaultValue={selected?.id} className={input}>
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
          )}
          {tab === "businesses" && sp.imported !== undefined && (
            <p role="status" className="rounded-lg border border-teal-300 bg-teal-50 px-3 py-2 text-sm text-teal-900 dark:border-teal-800 dark:bg-teal-950/40 dark:text-teal-100">
              {Number(sp.imported) || 0} organisation(s) queued for checking{Number(sp.skipped) ? `, ${Number(sp.skipped)} row(s) skipped as invalid` : ""}. Each one is checked against its own website and appears below when its batch finishes. Quotes that cannot be found on their source page are dropped.
            </p>
          )}
          {tab === "businesses" && (await BusinessesTab({ orgId, productId: selected!.id, canAct }))}
          {tab === "outreach" && (await OutreachTab({ org: s.organization, productId: selected!.id, canAct, isOwner }))}
          {tab === "inbox" && (await InboxTab({ orgId, productId: selected!.id, canAct }))}
          {tab === "suppressions" && (await SuppressionsTab({ orgId, canAct, isOwner }))}
        </div>
      )}
    </>
  );
}

function QueueButton({ task, productId, children, secondary }: { task: string; productId: number; children: React.ReactNode; secondary?: boolean }) {
  return (
    <form action={queueAcquisitionTask}>
      <input type="hidden" name="task" value={task} />
      <input type="hidden" name="productId" value={productId} />
      <SubmitButton className={secondary ? btnSecondary : btnPrimary} pendingText="Queuing...">
        {children}
      </SubmitButton>
    </form>
  );
}

async function BusinessesTab({ orgId, productId, canAct }: { orgId: number; productId: number; canAct: boolean }) {
  const db = await getDb();
  const rows = await db
    .select()
    .from(businesses)
    .where(and(eq(businesses.organizationId, orgId), eq(businesses.productId, productId)))
    .orderBy(desc(businesses.score), desc(businesses.id))
    .limit(80);
  return (
    <>
      <Card>
        <CardTitle action={canAct ? <QueueButton task="business_discovery" productId={productId}>Discover businesses</QueueButton> : undefined}>Discovery</CardTitle>
        <p className="text-sm text-stone-600 dark:text-stone-400">
          Uses only public sources: Wikidata, GitHub organisations, public discussions already collected as research, and each organisation&apos;s own website (robots.txt respected). Contact channels are role addresses published by the
          organisation, contact forms or partner pages; never personal addresses. Scores come from evidence and are never invented.
        </p>
        {canAct && (
          <details className="mt-3">
            <summary className="cursor-pointer text-sm font-medium text-teal-800 dark:text-teal-300">Import researched organisations</summary>
            <form action={importResearch} className="mt-3 space-y-3">
              <input type="hidden" name="productId" value={productId} />
              <p className="text-xs text-stone-500 dark:text-stone-400">
                A JSON array of objects with name, website, industry, country, kind, evidence (url, quote, source, date), contactChannel, contactType and contactSourceUrl. Nothing in it is trusted: quotes are re-checked on their source page,
                contacts are kept only when they are role addresses on the organisation&apos;s own site, and every organisation is qualified like a discovered one. At most 100 per import.
              </p>
              <div>
                <label htmlFor="imp-file" className={label}>
                  JSON file
                </label>
                <input id="imp-file" name="file" type="file" accept="application/json,.json" className={input} />
              </div>
              <div>
                <label htmlFor="imp-json" className={label}>
                  Or paste JSON
                </label>
                <textarea id="imp-json" name="json" rows={4} className={input} />
              </div>
              <SubmitButton className={btnSecondary} pendingText="Importing...">
                Import and check
              </SubmitButton>
            </form>
          </details>
        )}
      </Card>
      {rows.length === 0 ? <Empty>No businesses yet. Run discovery to find some.</Empty> : rows.map((b) => <BusinessCard key={b.id} b={b} />)}
    </>
  );
}

async function OutreachTab({ org, productId, canAct, isOwner }: { org: Awaited<ReturnType<typeof requireSession>>["organization"]; productId: number; canAct: boolean; isOwner: boolean }) {
  const db = await getDb();
  const readiness = await computeReadiness(db, org, productId);
  const st = settingsOf(org);
  const msgs = await db
    .select({ m: outreachMessages, name: businesses.name })
    .from(outreachMessages)
    .innerJoin(businesses, eq(businesses.id, outreachMessages.businessId))
    .where(eq(outreachMessages.organizationId, org.id))
    .orderBy(desc(outreachMessages.id))
    .limit(100);
  const queue = msgs.filter((r) => r.m.status === "draft" || r.m.status === "approved" || r.m.status === "queued");
  const log = msgs.filter((r) => !queue.includes(r));
  const ticked = new Set(st.checklist ?? []);
  return (
    <>
      <Card>
        <CardTitle>
          <span className={`${pill} ${readiness.ready ? tone.good : tone.bad}`}>{readiness.ready ? "Outreach is ready" : "Outreach is off"}</span>
        </CardTitle>
        <p className="mb-3 text-sm text-stone-600 dark:text-stone-400">
          Nothing is sent until every required check passes. DNS records are checked live{readiness.senderDomain ? ` for ${readiness.senderDomain}` : ""}.
        </p>
        <ul className="divide-y divide-stone-200 dark:divide-stone-800">
          {readiness.checks.map((c) => (
            <li key={c.key} className="flex flex-wrap items-start gap-3 py-2 text-sm">
              <span className={`${pill} ${c.ok ? tone.good : c.required ? tone.bad : tone.warn}`}>{c.ok ? "pass" : c.required ? "fail" : "advice"}</span>
              <div className="min-w-0 flex-1">
                <p className="font-medium text-stone-900 dark:text-stone-100">{c.label}</p>
                <p className="break-words font-mono text-xs text-stone-500 dark:text-stone-400">{c.detail}</p>
                {!c.ok && c.fix && <p className="text-stone-700 dark:text-stone-300">How to fix: {c.fix}</p>}
              </div>
            </li>
          ))}
        </ul>
      </Card>

      <Card>
        <CardTitle>Settings {isOwner ? "" : "(owner only)"}</CardTitle>
        <form action={saveOutreachSettings} className="space-y-4">
          <fieldset disabled={!isOwner} className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="o-sender" className={label}>
                  Sender name
                </label>
                <input id="o-sender" name="senderName" defaultValue={st.senderName ?? ""} className={input} maxLength={120} />
              </div>
              <div>
                <label htmlFor="o-limit" className={label}>
                  Daily limit (max {MAX_DAILY_LIMIT})
                </label>
                <input id="o-limit" name="dailyLimit" type="number" min={1} max={MAX_DAILY_LIMIT} defaultValue={dailyLimitOf(st)} className={input} />
              </div>
            </div>
            <div>
              <label htmlFor="o-addr" className={label}>
                Physical postal address (required in every email)
              </label>
              <textarea id="o-addr" name="postalAddress" rows={2} defaultValue={st.postalAddress ?? ""} className={input} maxLength={400} />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="o-blocked" className={label}>
                  Blocked countries (codes; default {DEFAULT_BLOCKED_COUNTRIES.join(", ")})
                </label>
                <input id="o-blocked" name="blockedCountries" defaultValue={blockedCountriesOf(st).join(", ")} className={input} />
                <p className="mt-1 text-xs text-stone-500">Canada (CASL) and Germany require prior consent. Remove them only after legal review.</p>
              </div>
              <div>
                <label htmlFor="o-dkim" className={label}>
                  DKIM selector (optional)
                </label>
                <input id="o-dkim" name="dkimSelector" defaultValue={st.dkimSelector ?? ""} className={input} placeholder="google, selector1, …" />
              </div>
            </div>
            <div className="space-y-1.5">
              <p className={label}>Owner confirmations</p>
              {OUTREACH_CHECKLIST.map((c) => (
                <label key={c.key} className="flex items-start gap-2 text-sm text-stone-700 dark:text-stone-300">
                  <input type="checkbox" name="checklist" value={c.key} defaultChecked={ticked.has(c.key)} className="mt-1" />
                  {c.label}
                </label>
              ))}
            </div>
            <label className="flex items-center gap-2 text-sm font-medium text-stone-800 dark:text-stone-200">
              <input type="checkbox" name="enabled" defaultChecked={st.enabled === true} />
              Switch outreach on (only takes effect when every confirmation and the sender details are complete)
            </label>
          </fieldset>
          {isOwner && <SubmitButton className={btnPrimary}>Save settings</SubmitButton>}
        </form>
      </Card>

      <Card>
        <CardTitle
          action={
            canAct ? (
              <div className="flex gap-2">
                <QueueButton task="outreach" productId={productId} secondary>
                  Prepare drafts
                </QueueButton>
                <form action={sendApprovedNow}>
                  <SubmitButton className={btnSecondary} pendingText="Sending...">
                    Send approved now
                  </SubmitButton>
                </form>
              </div>
            ) : undefined
          }
        >
          Approval queue
        </CardTitle>
        {queue.length === 0 ? (
          <Empty>No messages are waiting.</Empty>
        ) : (
          <div className="space-y-4">
            {queue.map(({ m, name }) => (
              <div key={m.id} className="rounded-lg border border-stone-200 p-3 dark:border-stone-800">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium text-stone-900 dark:text-stone-100">{name}</span>
                  <span className="text-stone-500">to {m.toAddress} · {m.step === 1 ? "proposal" : "follow-up"}</span>
                  <span className={`${pill} ${m.status === "approved" ? tone.good : tone.warn}`}>{m.status === "draft" ? "waiting for approval" : m.status}</span>
                </div>
                <p className="mt-1 text-sm font-medium">{m.subject}</p>
                <pre className="mt-1 whitespace-pre-wrap break-words font-sans text-sm text-stone-700 dark:text-stone-300">{m.body}</pre>
                {m.policy && m.policy.reasons.length > 0 && <p className="mt-1 text-xs text-stone-500">Policy: {m.policy.reasons.join(" ")}</p>}
                {canAct && (
                  <div className="mt-2 space-y-2">
                    <div className="flex gap-2">
                      {m.status === "draft" && (
                        <IdForm action={approveOutreach} id={m.id} className={btnPrimary}>
                          Approve
                        </IdForm>
                      )}
                      <form action={cancelOutreach}>
                        <input type="hidden" name="id" value={m.id} />
                        <ConfirmButton className={btnDanger} message="Cancel this message?">
                          Cancel
                        </ConfirmButton>
                      </form>
                    </div>
                    <details>
                      <summary className="cursor-pointer text-sm text-teal-700 dark:text-teal-400">Edit</summary>
                      <form action={editOutreach} className="mt-2 space-y-2">
                        <input type="hidden" name="id" value={m.id} />
                        <input name="subject" defaultValue={m.subject} maxLength={60} className={input} aria-label="Subject" />
                        <textarea name="text" rows={8} defaultValue={mainText(m.body)} className={input} aria-label="Message text" />
                        <p className="text-xs text-stone-500">The footer (sender, address, reason, unsubscribe link) is added again automatically. Saving returns the message to approval.</p>
                        <SubmitButton className={btnSecondary}>Save edit</SubmitButton>
                      </form>
                    </details>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>

      <Card>
        <CardTitle>Sent log</CardTitle>
        {log.length === 0 ? (
          <Empty>Nothing sent yet.</Empty>
        ) : (
          <table className="w-full text-left text-sm">
            <thead className="text-xs uppercase text-stone-500">
              <tr>
                <th className="py-1 pr-3">Business</th>
                <th className="pr-3">Message</th>
                <th className="pr-3">Status</th>
                <th className="pr-3">When</th>
                <th>Note</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-stone-200 dark:divide-stone-800">
              {log.map(({ m, name }) => (
                <tr key={m.id}>
                  <td className="py-1.5 pr-3">{name}</td>
                  <td className="pr-3">{m.step === 1 ? "Proposal" : "Follow-up"}</td>
                  <td className="pr-3">
                    <span className={`${pill} ${m.status === "sent" || m.status === "replied" ? tone.good : m.status === "bounced" || m.status === "failed" || m.status === "blocked" ? tone.bad : tone.neutral}`}>{m.status}</span>
                  </td>
                  <td className="pr-3">{formatDateTime(m.sentAt ?? m.createdAt)}</td>
                  <td className="text-xs text-stone-500">{m.error || m.policy?.reasons.join(" ") || ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}

const CLS_TONE: Record<string, string> = { interested: tone.good, question: tone.good, not_interested: tone.neutral, unsubscribe: tone.warn, bounce: tone.bad, out_of_office: tone.neutral, other: tone.neutral, unclassified: tone.warn };

async function InboxTab({ orgId, productId, canAct }: { orgId: number; productId: number; canAct: boolean }) {
  const db = await getDb();
  const rows = await db.select().from(inboundMessages).where(eq(inboundMessages.organizationId, orgId)).orderBy(desc(inboundMessages.receivedAt)).limit(60);
  const drafts = await suggestedReplies(db, orgId, rows.map((r) => r.id));
  return (
    <>
      <Card>
        <CardTitle action={canAct ? <QueueButton task="inbox" productId={productId}>Check inbox now</QueueButton> : undefined}>Replies</CardTitle>
        <p className="text-sm text-stone-600 dark:text-stone-400">AURA reads and classifies replies but never answers on its own. Suggested replies are drafts for you to send.</p>
      </Card>
      {rows.length === 0 ? (
        <Empty>No messages yet. Connect an IMAP mailbox in Settings › Connectors.</Empty>
      ) : (
        rows.map((r) => (
          <Card key={r.id}>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className={`${pill} ${CLS_TONE[r.classification] ?? tone.neutral}`}>{r.classification.replace("_", " ")}</span>
              <span className="font-medium text-stone-900 dark:text-stone-100">{r.subject || "(no subject)"}</span>
              <span className="text-stone-500">
                {r.fromAddress} · {formatDateTime(r.receivedAt)}
              </span>
              {r.leadId && (
                <Link href="/leads" className="text-teal-700 underline dark:text-teal-400">
                  lead #{r.leadId}
                </Link>
              )}
              {r.handledAt && <span className={`${pill} ${tone.neutral}`}>handled</span>}
            </div>
            <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words font-sans text-sm text-stone-700 dark:text-stone-300">{r.snippet}</pre>
            {drafts.get(r.id) && (
              <div className="mt-2 rounded-lg bg-stone-50 p-3 dark:bg-stone-900">
                <p className="text-xs font-semibold uppercase text-stone-500">Suggested reply (not sent)</p>
                <pre className="mt-1 whitespace-pre-wrap break-words font-sans text-sm">{drafts.get(r.id)}</pre>
              </div>
            )}
            {canAct && (
              <div className="mt-2 flex gap-2">
                {!drafts.get(r.id) && (r.classification === "interested" || r.classification === "question") && (
                  <IdForm action={draftReply} id={r.id} className={btnSecondary}>
                    Suggest a reply
                  </IdForm>
                )}
                {!r.handledAt && (
                  <IdForm action={markInboundHandled} id={r.id} className={btnGhost}>
                    Mark handled
                  </IdForm>
                )}
              </div>
            )}
          </Card>
        ))
      )}
    </>
  );
}

async function SuppressionsTab({ orgId, canAct, isOwner }: { orgId: number; canAct: boolean; isOwner: boolean }) {
  const db = await getDb();
  const rows = await db.select().from(suppressions).where(eq(suppressions.organizationId, orgId)).orderBy(desc(suppressions.id)).limit(500);
  return (
    <Card>
      <CardTitle>Suppression list</CardTitle>
      <p className="mb-3 text-sm text-stone-600 dark:text-stone-400">Addresses and domains that are never contacted. Opt-outs and bounces are added automatically. Only the owner can remove an entry.</p>
      {canAct && (
        <form action={addManualSuppression} className="mb-4 flex items-end gap-2">
          <div className="flex-1">
            <label htmlFor="sup-v" className={label}>
              Email address or @domain
            </label>
            <input id="sup-v" name="value" required className={input} placeholder="info@example.com or @example.com" />
          </div>
          <SubmitButton className={btnPrimary}>Add</SubmitButton>
        </form>
      )}
      {rows.length === 0 ? (
        <Empty>No suppressions.</Empty>
      ) : (
        <ul className="divide-y divide-stone-200 dark:divide-stone-800">
          {rows.map((r) => (
            <li key={r.id} className="flex items-center justify-between gap-3 py-2 text-sm">
              <span className="font-mono">{r.value}</span>
              <span className="flex items-center gap-3 text-stone-500">
                {r.reason.replace("_", " ")} · {formatDateTime(r.createdAt)}
                {isOwner && (
                  <form action={deleteSuppression}>
                    <input type="hidden" name="id" value={r.id} />
                    <ConfirmButton className={btnDanger} message="Remove this suppression? The address could be contacted again.">
                      Remove
                    </ConfirmButton>
                  </form>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
