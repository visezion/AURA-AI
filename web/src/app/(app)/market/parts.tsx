import Link from "next/link";
import { Check, X } from "lucide-react";
import { Pill, pillLink, timeAgo, type Tone } from "@/components/cc";
import { SubmitButton } from "@/components/client";
import { btnGhost, btnSecondary } from "@/components/ui";
import type { Finding } from "@/db/schema";
import { queueTask, setFindingStatus } from "./actions";

export const CLAIM_LABEL = { fact: "Fact", inference: "Inference", hypothesis: "Hypothesis" } as const;
const CLAIM_TONE: Record<string, Tone> = { fact: "green", inference: "amber", hypothesis: "violet" };
const IMPACT_TONE: Record<string, Tone> = { high: "red", medium: "amber", low: "grey" };

export function ClaimBadge({ claim }: { claim: string }) {
  return <Pill tone={CLAIM_TONE[claim] ?? "grey"}>{CLAIM_LABEL[claim as keyof typeof CLAIM_LABEL] ?? claim}</Pill>;
}

export function ClaimLegend() {
  return (
    <p className="mb-5 text-xs text-stone-500 dark:text-stone-400">
      <ClaimBadge claim="fact" /> the cited source says it, quote checked word for word · <ClaimBadge claim="inference" /> concluded from the evidence, not stated
      · <ClaimBadge claim="hypothesis" /> an untested idea, low confidence.
    </p>
  );
}

export function ProductPicker({ base, list, selected, extra = "" }: { base: string; list: { id: number; name: string }[]; selected: number; extra?: string }) {
  if (list.length < 2) return null;
  return (
    <nav aria-label="Choose product" className="mb-5 flex flex-wrap gap-2">
      {list.map((p) => (
        <Link key={p.id} href={`${base}?product=${p.id}${extra}`} className={pillLink(p.id === selected)} aria-current={p.id === selected ? "page" : undefined}>
          {p.name}
        </Link>
      ))}
    </nav>
  );
}

export function QueueButton({ productId, task, back, children, disabled }: { productId: number; task: string; back: "/market" | "/competitors"; children: string; disabled?: boolean }) {
  if (disabled) return null;
  return (
    <form action={queueTask.bind(null, productId, task, back)}>
      <SubmitButton className={btnSecondary} pendingText="Queuing…">{children}</SubmitButton>
    </form>
  );
}

export function NoticeBar({ notice, error }: { notice?: string; error?: string }) {
  if (error) return <p role="alert" className="mb-4 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-900 dark:border-red-800 dark:bg-red-950/40 dark:text-red-100">{error}</p>;
  if (notice === "queued") return <p role="status" className="mb-4 rounded-lg border border-teal-300 bg-teal-50 px-3 py-2 text-sm text-teal-900 dark:border-teal-800 dark:bg-teal-950/40 dark:text-teal-100">Queued. Results appear here when the run finishes.</p>;
  if (notice === "added") return <p role="status" className="mb-4 rounded-lg border border-teal-300 bg-teal-50 px-3 py-2 text-sm text-teal-900 dark:border-teal-800 dark:bg-teal-950/40 dark:text-teal-100">Competitor added. Run &ldquo;Check for changes&rdquo; to read its public pages.</p>;
  if (notice === "already") return <p role="status" className="mb-4 rounded-lg border border-stone-300 bg-stone-50 px-3 py-2 text-sm text-stone-700 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-300">That task is already queued for this hour.</p>;
  return null;
}

export function FindingCard({ f, canEdit, now }: { f: Finding; canEdit: boolean; now: number }) {
  const stale = f.status === "stale" || (f.freshUntil !== null && f.freshUntil.getTime() < now);
  return (
    <li className="rounded-lg border border-stone-200 bg-stone-50 p-3 dark:border-stone-800 dark:bg-stone-950/50">
      <div className="flex flex-wrap items-center gap-2">
        <ClaimBadge claim={f.claimType} />
        <span className="font-medium text-stone-900 dark:text-stone-50">{f.title}</span>
        {f.status !== "new" && <Pill tone={f.status === "accepted" ? "teal" : "grey"}>{f.status}</Pill>}
        {stale && <Pill tone="red">stale, re-check</Pill>}
      </div>
      {f.detail && <p className="mt-1 whitespace-pre-wrap text-sm text-stone-700 dark:text-stone-300">{f.detail}</p>}
      {f.quote && <blockquote className="mt-2 border-l-2 border-stone-300 pl-3 text-sm italic text-stone-600 dark:border-stone-600 dark:text-stone-400">&ldquo;{f.quote}&rdquo;</blockquote>}
      {f.recommendedAction && <p className="mt-2 text-sm"><span className="font-medium">Suggested action:</span> {f.recommendedAction}</p>}
      <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-stone-500">
        <span>Confidence {f.confidence}%</span>
        <Pill tone={IMPACT_TONE[f.impact] ?? "grey"}>{f.impact} impact</Pill>
        <span>
          {f.sourceUrl ? <a href={f.sourceUrl} target="_blank" rel="noopener noreferrer nofollow" className="underline">source</a> : "no source link"}
          {f.sourceDate ? `, published ${f.sourceDate.toISOString().slice(0, 10)}` : ""}
        </span>
        <span>{f.evidenceIds.length} evidence item(s)</span>
        <span>found {timeAgo(f.createdAt)}</span>
        {f.freshUntil && <span>{stale ? "expired" : "fresh until"} {f.freshUntil.toISOString().slice(0, 10)}</span>}
      </p>
      {canEdit && (
        <div className="mt-2 flex gap-2">
          {f.status !== "accepted" && (
            <form action={setFindingStatus.bind(null, f.id, "accepted")}>
              <button type="submit" className={btnGhost}><Check className="size-4" aria-hidden /> Accept</button>
            </form>
          )}
          {f.status !== "dismissed" ? (
            <form action={setFindingStatus.bind(null, f.id, "dismissed")}>
              <button type="submit" className={btnGhost}><X className="size-4" aria-hidden /> Dismiss</button>
            </form>
          ) : (
            <form action={setFindingStatus.bind(null, f.id, "new")}>
              <button type="submit" className={btnGhost}>Restore</button>
            </form>
          )}
        </div>
      )}
    </li>
  );
}
