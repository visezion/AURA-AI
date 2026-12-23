import { useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Play, Trash2 } from "lucide-react";
import { Fragment, useEffect, useRef, useState, type FormEvent } from "react";
import { errorMessage } from "../../api/client";
import { useSubmitKey } from "../../api/useSubmitKey";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, EmptyState, ErrorState, formatDate, Notice, SelectField, Skeleton, TextField } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import { canWriteContent } from "../content/logic";
import { safeHttpUrl } from "../knowledge/api";
import { isRunActive, researchKeys, useDeleteFinding, useFindings, useKeywords, useRuns, useStartRun, type Finding, type Keyword, type ResearchKind } from "./api";

const CONFIDENCE_TONE: Record<string, "success" | "warning" | "danger" | "neutral"> = { high: "success", medium: "warning", low: "danger" };
const RUN_TONE: Record<string, "success" | "warning" | "danger" | "info" | "neutral"> = { queued: "info", running: "info", succeeded: "success", failed: "danger", blocked: "warning", cancelled: "neutral" };

/** Starts research runs and shows recent runs with live status. */
export function RunPanel({ productId, kind, title, focusHint, actionLabel }: { productId: string; kind: ResearchKind; title: string; focusHint: string; actionLabel: string }) {
  const scope = useScope();
  const qc = useQueryClient();
  const key = useSubmitKey();
  const [focus, setFocus] = useState("");
  const runs = useRuns(scope, productId, kind);
  const start = useStartRun(scope, productId);
  const canWrite = canWriteContent(scope.role);
  const active = runs.data?.some((r) => isRunActive(r.status)) ?? false;
  const wasActive = useRef(false);
  useEffect(() => {
    if (wasActive.current && !active) void qc.invalidateQueries({ queryKey: researchKeys.all(scope, productId) });
    wasActive.current = active;
  }, [active, qc, scope, productId]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    start.mutate({ body: { kind, focus: focus.trim() || undefined }, key: key.get() }, { onSuccess: () => { key.reset(); setFocus(""); } });
  };

  return (
    <Card title={title}>
      {canWrite ? (
        <form className="form" onSubmit={submit}>
          <TextField label="Focus (optional)" maxLength={500} value={focus} onChange={(e) => setFocus(e.target.value)} hint={focusHint} />
          <div><Button variant="primary" type="submit" busy={start.isPending} disabled={active}><Play size={16} aria-hidden="true" /> {actionLabel}</Button></div>
          {start.isError && <Notice tone="danger">{errorMessage(start.error)}</Notice>}
        </form>
      ) : <p className="muted">Viewers can read research results but cannot start runs.</p>}
      <p className="small muted">Each run uses one unit of your monthly research quota. Results are sourced from public web pages and your product knowledge, and are never published automatically.</p>
      <div aria-live="polite">
        {runs.isPending ? <Skeleton lines={2} label="Loading runs" /> : runs.isError ? <ErrorState error={runs.error} onRetry={() => void runs.refetch()} title="Could not load runs" /> : runs.data.length === 0 ? (
          <p className="muted">No runs yet.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Recent runs</caption>
              <thead><tr><th>Started</th><th>Focus</th><th>Status</th><th className="num">Findings</th></tr></thead>
              <tbody>
                {runs.data.map((r) => (
                  <tr key={r.id}>
                    <td>{formatDate(r.created_at)}</td>
                    <td>{r.focus ?? <span className="muted">General</span>}</td>
                    <td><Badge tone={RUN_TONE[r.status] ?? "neutral"}>{r.status}</Badge>{r.error_code && <span className="small muted"> {r.error_code.replace(/_/g, " ")}</span>}</td>
                    <td className="num">{r.status === "succeeded" ? r.findings_count : "-"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Card>
  );
}

function DetailValue({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span className="muted">unknown</span>;
  if (Array.isArray(value)) return <>{value.map((v) => (typeof v === "object" ? JSON.stringify(v) : String(v))).join(", ")}</>;
  if (typeof value === "object") return <>{JSON.stringify(value)}</>;
  return <>{String(value)}</>;
}

/** Presentational finding body. Untrusted finding text is always rendered as plain text. */
export function FindingBody({ finding }: { finding: Finding }) {
  const entries = Object.entries(finding.details ?? {});
  return (
    <>
      <div className="row">
        <h3>{finding.title}</h3>
        <Badge tone={CONFIDENCE_TONE[finding.confidence] ?? "neutral"}>{finding.confidence} confidence</Badge>
        {finding.inferred_from_product_knowledge && <Badge tone="info">Inferred from product knowledge</Badge>}
      </div>
      <p style={{ whiteSpace: "pre-wrap", margin: 0 }}>{finding.summary}</p>
      {entries.length > 0 && (
        <dl className="kv small">
          {entries.map(([k, v]) => <Fragment key={k}><dt>{k.replace(/_/g, " ")}</dt><dd><DetailValue value={v} /></dd></Fragment>)}
        </dl>
      )}
      {finding.sources.length > 0 ? (
        <div>
          <span className="small muted">Sources</span>
          <ul className="sources">
            {finding.sources.map((s, i) => {
              const href = safeHttpUrl(s.url);
              return (
                <li key={`${s.url}-${i}`}>
                  {href ? <a href={href} target="_blank" rel="noopener noreferrer">{s.title || href} <ExternalLink size={12} aria-hidden="true" /><span className="sr-only"> (opens in a new tab)</span></a> : <span>{s.title || s.url}</span>}
                  <span className="small muted"> retrieved {formatDate(s.retrieved_at)}</span>
                  {s.quote && <blockquote className="small muted" style={{ margin: "0.2rem 0 0" }}>&ldquo;{s.quote}&rdquo;</blockquote>}
                </li>
              );
            })}
          </ul>
        </div>
      ) : <p className="small muted">No external sources. This finding comes from your product knowledge only.</p>}
    </>
  );
}

export function FindingCard({ finding, productId, canDelete }: { finding: Finding; productId: string; canDelete: boolean }) {
  const scope = useScope();
  const toast = useToast();
  const remove = useDeleteFinding(scope, productId);
  const [confirming, setConfirming] = useState(false);
  return (
    <article className="finding" aria-label={finding.title}>
      <FindingBody finding={finding} />
      <div className="row small muted">
        <span>Found {formatDate(finding.created_at)}</span>
        {canDelete && <Button onClick={() => setConfirming(true)} aria-label={`Delete finding ${finding.title}`}><Trash2 size={14} aria-hidden="true" /> Delete</Button>}
      </div>
      <ConfirmDialog open={confirming} title="Delete finding" confirmLabel="Delete" danger busy={remove.isPending} error={remove.error} onClose={() => { setConfirming(false); remove.reset(); }}
        onConfirm={() => remove.mutate(finding.id, { onSuccess: () => { toast.success("Finding deleted."); setConfirming(false); } })}>
        <p>This permanently removes the finding and its sources. Run research again to regenerate it.</p>
      </ConfirmDialog>
    </article>
  );
}

export function FindingsList({ productId, kind, filter, emptyTitle, emptyText }: { productId: string; kind: ResearchKind; filter?: (f: Finding) => boolean; emptyTitle: string; emptyText: string }) {
  const scope = useScope();
  const q = useFindings(scope, productId, kind);
  const canWrite = canWriteContent(scope.role);
  if (q.isPending) return <Skeleton lines={4} label="Loading findings" />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} title="Could not load findings" />;
  const items = filter ? q.data.filter(filter) : q.data;
  if (items.length === 0) return <EmptyState title={emptyTitle}>{emptyText}</EmptyState>;
  return <div className="finding-list">{items.map((f) => <FindingCard key={f.id} finding={f} productId={productId} canDelete={canWrite} />)}</div>;
}

export function KeywordsTable({ keywords }: { keywords: Keyword[] }) {
  return (
    <div className="table-wrap">
      <table>
        <caption className="sr-only">Keyword ideas. Search volume is not available.</caption>
        <thead><tr><th>Keyword</th><th>Intent</th><th>Rationale</th><th>Search volume</th><th>Sources</th></tr></thead>
        <tbody>
          {keywords.map((k) => (
            <tr key={k.id}>
              <td><strong>{k.keyword}</strong></td>
              <td>{k.intent}</td>
              <td>{k.rationale}</td>
              <td>{k.search_volume === null ? <span className="muted">Not available</span> : k.search_volume.toLocaleString()}</td>
              <td>{k.source_urls.map((u, i) => { const href = safeHttpUrl(u); return href ? <span key={u}>{i > 0 && ", "}<a href={href} target="_blank" rel="noopener noreferrer">{new URL(href).hostname}<span className="sr-only"> (opens in a new tab)</span></a></span> : null; })}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const INTENTS = ["informational", "commercial", "navigational", "transactional"];

export function KeywordsCard({ productId }: { productId: string }) {
  const scope = useScope();
  const [intent, setIntent] = useState("");
  const q = useKeywords(scope, productId, intent);
  return (
    <Card title="Keyword ideas">
      <Notice tone="info">Search volume and difficulty are not available. No data source provides real figures, so none are shown or estimated. Keywords are ideas drawn from your product knowledge and public pages, with the search intent and reasoning given below.</Notice>
      <div className="filters">
        <SelectField label="Search intent" value={intent} onChange={(e) => setIntent(e.target.value)}>
          <option value="">All intents</option>
          {INTENTS.map((i) => <option key={i} value={i}>{i}</option>)}
        </SelectField>
      </div>
      {q.isPending ? <Skeleton lines={4} label="Loading keywords" /> : q.isError ? <ErrorState error={q.error} onRetry={() => void q.refetch()} title="Could not load keywords" /> : q.data.length === 0 ? (
        <EmptyState title="No keyword ideas yet">Run SEO research above to generate keyword ideas for this product.</EmptyState>
      ) : <KeywordsTable keywords={q.data} />}
    </Card>
  );
}
