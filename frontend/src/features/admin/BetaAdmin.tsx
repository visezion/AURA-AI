import { useState, type FormEvent, type ReactNode } from "react";
import { errorMessage } from "../../api/client";
import { Dialog } from "../../components/Dialog";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, EmptyState, ErrorState, formatDate, Notice, SelectField, Skeleton, TextArea } from "../../components/ui";
import { useBetaMutations, useBetaRequests, type BetaRequest, type BetaStatus } from "../beta/betaApi";
import { FEEDBACK_TYPES, useAdminFeedback, useAdminFeedbackStatus, type FeedbackMeta } from "../feedback/feedbackApi";

const BETA_TONE: Record<BetaStatus, "warning" | "info" | "success" | "danger"> = { unconfirmed: "warning", confirmed: "info", approved: "success", declined: "danger" };

function Pager({ offset, limit, total, onChange }: { offset: number; limit: number; total: number; onChange: (n: number) => void }) {
  return (
    <nav className="pager" aria-label="Pages">
      <Button disabled={offset === 0} onClick={() => onChange(Math.max(0, offset - limit))}>Previous</Button>
      <span className="small muted">{total === 0 ? "0" : `${offset + 1} to ${Math.min(offset + limit, total)}`} of {total}</span>
      <Button disabled={offset + limit >= total} onClick={() => onChange(offset + limit)}>Next</Button>
    </nav>
  );
}

/** Dialog that needs a written note or reason (3 to 500 characters); it is stored in the platform audit log. */
function NoteDialog({ title, intro, label, confirmLabel, danger, busy, error, onClose, onSubmit }: {
  title: string; intro: ReactNode; label: string; confirmLabel: string; danger?: boolean; busy: boolean; error: unknown; onClose: () => void; onSubmit: (note: string) => void;
}) {
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (note.trim().length < 3) return setProblem("Write at least 3 characters. It is recorded in the audit log.");
    setProblem(null);
    onSubmit(note.trim());
  };
  return (
    <Dialog open title={title} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button variant={danger ? "danger" : "primary"} type="submit" form="note-form" busy={busy}>{confirmLabel}</Button></>}>
      <form id="note-form" className="form" onSubmit={submit} noValidate>
        <div>{intro}</div>
        <TextArea label={label} rows={3} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} error={problem} />
        {error ? <Notice tone="danger">{errorMessage(error)}</Notice> : null}
      </form>
    </Dialog>
  );
}

type BetaAction = { request: BetaRequest; kind: "approved" | "declined" | "erase" };

export function BetaRequestsTab() {
  const toast = useToast();
  const [status, setStatus] = useState("");
  const [offset, setOffset] = useState(0);
  const [action, setAction] = useState<BetaAction | null>(null);
  const list = useBetaRequests(status, offset);
  const m = useBetaMutations();
  const close = () => { setAction(null); m.review.reset(); m.erase.reset(); };
  const run = (note: string) => {
    if (!action) return;
    if (action.kind === "erase") m.erase.mutate({ id: action.request.id, reason: note }, { onSuccess: () => { toast.success("Request erased."); close(); } });
    else m.review.mutate({ id: action.request.id, decision: action.kind, note }, { onSuccess: () => { toast.success(action.kind === "approved" ? "Request approved." : "Request declined."); close(); } });
  };
  return (
    <Card title="Beta requests">
      <p className="muted">Requests from the public beta page. Approving records the decision and your note only; it does not create an account or send an invitation (invite approved applicants from their organization, Settings, Members). Unconfirmed means the applicant has not proven the email address, or this deployment has no platform mail sender.</p>
      <SelectField label="Status" value={status} onChange={(e) => { setStatus(e.target.value); setOffset(0); }}>
        <option value="">All</option><option value="unconfirmed">Unconfirmed</option><option value="confirmed">Confirmed</option><option value="approved">Approved</option><option value="declined">Declined</option>
      </SelectField>
      {list.isPending ? <Skeleton lines={4} label="Loading beta requests" /> : list.isError ? <ErrorState error={list.error} onRetry={() => void list.refetch()} title="Could not load beta requests" /> : list.data.items.length === 0 ? <EmptyState title="No beta requests">Requests appear here after someone submits the public beta form.</EmptyState> : (
        <>
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Beta requests</caption>
              <thead><tr><th>Applicant</th><th>Company</th><th>Wants to market</th><th>Status</th><th>Received</th><th><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>
                {list.data.items.map((r) => (
                  <tr key={r.id}>
                    <td><strong>{r.name}</strong><div className="small muted">{r.email}</div></td>
                    <td>{r.company}<div className="small muted">{r.website}</div></td>
                    <td style={{ whiteSpace: "pre-wrap" }}>{r.interest}</td>
                    <td><Badge tone={BETA_TONE[r.status]}>{r.status}</Badge>{r.review_note && <div className="small muted">{r.review_note}</div>}</td>
                    <td>{formatDate(r.created_at)}</td>
                    <td>
                      {r.status !== "approved" && <Button onClick={() => setAction({ request: r, kind: "approved" })} aria-label={`Approve ${r.name}`}>Approve</Button>}{" "}
                      {r.status !== "declined" && <Button onClick={() => setAction({ request: r, kind: "declined" })} aria-label={`Decline ${r.name}`}>Decline</Button>}{" "}
                      <Button variant="danger" onClick={() => setAction({ request: r, kind: "erase" })} aria-label={`Erase request from ${r.name}`}>Erase</Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pager offset={offset} limit={list.data.limit} total={list.data.total} onChange={setOffset} />
        </>
      )}
      {action && (
        <NoteDialog
          title={action.kind === "erase" ? "Erase beta request" : action.kind === "approved" ? "Approve beta request" : "Decline beta request"}
          intro={action.kind === "erase" ? <>Permanently delete the request from <strong>{action.request.name}</strong> (data-subject erasure). This cannot be undone.</> : <>Record your decision on <strong>{action.request.name}</strong> ({action.request.company}).</>}
          label={action.kind === "erase" ? "Reason (required)" : "Note (required)"}
          confirmLabel={action.kind === "erase" ? "Erase" : action.kind === "approved" ? "Approve" : "Decline"}
          danger={action.kind === "erase"}
          busy={m.review.isPending || m.erase.isPending}
          error={m.review.error ?? m.erase.error}
          onClose={close}
          onSubmit={run}
        />
      )}
    </Card>
  );
}

const FEEDBACK_TONE = { new: "info", triaged: "warning", resolved: "success" } as const;

export function FeedbackTriageTab() {
  const toast = useToast();
  const [status, setStatus] = useState("");
  const [offset, setOffset] = useState(0);
  const [action, setAction] = useState<{ item: FeedbackMeta; to: "triaged" | "resolved" } | null>(null);
  const list = useAdminFeedback(status, offset);
  const m = useAdminFeedbackStatus();
  const close = () => { setAction(null); m.reset(); };
  const label = (kind: string) => FEEDBACK_TYPES.find((t) => t.value === kind)?.label ?? kind;
  return (
    <Card title="Customer feedback">
      <p className="muted">Metadata only: the text of a report is private to the organization and is shown only with an approved support-access grant.</p>
      <SelectField label="Status" value={status} onChange={(e) => { setStatus(e.target.value); setOffset(0); }}>
        <option value="">All</option><option value="new">New</option><option value="triaged">Triaged</option><option value="resolved">Resolved</option>
      </SelectField>
      {list.isPending ? <Skeleton lines={4} label="Loading feedback" /> : list.isError ? <ErrorState error={list.error} onRetry={() => void list.refetch()} title="Could not load feedback" /> : list.data.items.length === 0 ? <EmptyState title="No feedback reports">Reports sent from the console appear here.</EmptyState> : (
        <>
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Feedback reports</caption>
              <thead><tr><th>Organization</th><th>Type</th><th>Severity</th><th>Status</th><th>Length</th><th>Sent</th><th><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>
                {list.data.items.map((f) => (
                  <tr key={f.id}>
                    <td>{f.tenant_name}</td><td>{label(f.kind)}</td><td>{f.severity ?? "-"}</td>
                    <td><Badge tone={FEEDBACK_TONE[f.status]}>{f.status}</Badge></td>
                    <td>{f.message_length} chars</td><td>{formatDate(f.created_at)}</td>
                    <td>
                      {f.status === "new" && <Button onClick={() => setAction({ item: f, to: "triaged" })} aria-label={`Triage report from ${f.tenant_name}`}>Triage</Button>}{" "}
                      {f.status !== "resolved" && <Button onClick={() => setAction({ item: f, to: "resolved" })} aria-label={`Resolve report from ${f.tenant_name}`}>Resolve</Button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pager offset={offset} limit={list.data.limit} total={list.data.total} onChange={setOffset} />
        </>
      )}
      {action && (
        <NoteDialog
          title={action.to === "triaged" ? "Mark as triaged" : "Mark as resolved"}
          intro={<>Report from <strong>{action.item.tenant_name}</strong>.</>}
          label="Reason (required)"
          confirmLabel={action.to === "triaged" ? "Triage" : "Resolve"}
          busy={m.isPending}
          error={m.error}
          onClose={close}
          onSubmit={(reason) => m.mutate({ id: action.item.id, status: action.to, reason }, { onSuccess: () => { toast.success("Status updated."); close(); } })}
        />
      )}
    </Card>
  );
}
