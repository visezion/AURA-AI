import { Archive, ArrowLeft, Check, CalendarClock, Send, X } from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useParams } from "react-router-dom";
import { errorMessage } from "../../api/client";
import type { ContentClaim, ContentDetail } from "../../api/types";
import { useSubmitKey } from "../../api/useSubmitKey";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Dialog } from "../../components/Dialog";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, EmptyState, ErrorState, formatDate, Notice, PageHeader, SelectField, Skeleton, TextArea, TextField } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import { SourceLink } from "../knowledge/KnowledgeTab";
import { useChannels, useSchedule } from "../publishing/api";
import { useContent, useContentActions } from "./api";
import { QaBadge } from "./ContentListPage";
import { availableActions, counterFor, editReturnsToReview, diffLines, localToUtcIso, STATUS_LABEL, STATUS_TONE, type Counter } from "./logic";

export function ContentDetailPage() {
  const { contentId = "" } = useParams();
  const scope = useScope();
  const query = useContent(scope, contentId);
  if (query.isPending) return <Skeleton lines={8} label="Loading content" />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} title="Could not load content" />;
  return <ContentDetailView content={query.data} />;
}

export function CounterText({ counter }: { counter: Counter }) {
  if (!counter) return null;
  return (
    <p className={`counter${counter.over ? " over" : counter.near ? " near" : ""}`} aria-live="polite">
      {counter.used} / {counter.max} {counter.unit}{counter.over ? ` - ${counter.used - counter.max} over the limit` : ""}
    </p>
  );
}

type Dlg = "approve" | "reject" | "archive" | "submit" | "schedule" | null;

function ContentDetailView({ content }: { content: ContentDetail }) {
  const scope = useScope();
  const toast = useToast();
  const actions = useContentActions(scope, content.id);
  const allowed = availableActions(content.status, scope.role);
  const [dialog, setDialog] = useState<Dlg>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const hasUnsupported = content.claims.some((c) => c.status === "unsupported");
  const done = (msg: string) => () => { setDialog(null); toast.success(msg); };

  return (
    <>
      <p><Link to="/content" className="back"><ArrowLeft size={14} /> All content</Link></p>
      <PageHeader
        title={content.title || "Untitled draft"}
        description={`${content.channel} / ${content.format} - version ${content.version}`}
        actions={
          <>
            <Badge tone={STATUS_TONE[content.status]}>{STATUS_LABEL[content.status]}</Badge>
            <QaBadge status={content.qa_status} />
            {allowed.includes("submit") && <Button variant="primary" onClick={() => setDialog("submit")}><Send size={16} /> Submit for review</Button>}
            {allowed.includes("approve") && <Button variant="primary" onClick={() => setDialog("approve")}><Check size={16} /> Approve</Button>}
            {allowed.includes("reject") && <Button variant="danger" onClick={() => setDialog("reject")}><X size={16} /> Reject</Button>}
            {allowed.includes("schedule") && <Button variant="primary" onClick={() => setDialog("schedule")}><CalendarClock size={16} /> Schedule</Button>}
            {allowed.includes("archive") && <Button onClick={() => setDialog("archive")}><Archive size={16} /> Archive</Button>}
          </>
        }
      />
      {scope.role === "viewer" && <Notice tone="info">You have read-only access to this workspace.</Notice>}
      {hasUnsupported && <Notice tone="warning">Some claims in this draft are not supported by your knowledge base. Review them before approving.</Notice>}
      {content.status === "in_review" && !allowed.includes("approve") && scope.role !== "viewer" && <Notice tone="info">Waiting for an owner, admin or operator to review.</Notice>}
      <div className="split">
        <div>
          <EditorCard key={content.version} content={content} canEdit={allowed.includes("edit")} />
          <ClaimsCard claims={content.claims} />
          <VersionsCard content={content} selected={selected} onSelect={setSelected} />
        </div>
        <div>
          <QaCard content={content} />
          <ApprovalsCard content={content} />
        </div>
      </div>

      <ConfirmDialog open={dialog === "submit"} title="Submit for review?" confirmLabel="Submit" busy={actions.submit.isPending} error={actions.submit.error}
        onConfirm={() => actions.submit.mutate({ version: content.version }, { onSuccess: done("Submitted for review.") })} onClose={() => { actions.submit.reset(); setDialog(null); }}>
        Reviewers will be able to approve or reject this draft. Quality checks must pass.
      </ConfirmDialog>
      <ConfirmDialog open={dialog === "archive"} title="Archive content?" confirmLabel="Archive" danger busy={actions.archive.isPending} error={actions.archive.error}
        onConfirm={() => actions.archive.mutate({ version: content.version }, { onSuccess: done("Content archived.") })} onClose={() => { actions.archive.reset(); setDialog(null); }}>
        Archived content leaves the review queue. Nothing is deleted.
      </ConfirmDialog>
      {dialog === "approve" && <NoteDialog title="Approve content" label="Note (optional)" confirmLabel="Approve" required={false} warning={hasUnsupported ? "This draft still has unsupported claims." : undefined}
        busy={actions.approve.isPending} error={actions.approve.error} onClose={() => { actions.approve.reset(); setDialog(null); }}
        onSubmit={(note) => actions.approve.mutate({ version: content.version, note: note || undefined }, { onSuccess: done("Content approved.") })} />}
      {dialog === "reject" && <NoteDialog title="Reject content" label="Reason" confirmLabel="Reject" required danger
        busy={actions.reject.isPending} error={actions.reject.error} onClose={() => { actions.reject.reset(); setDialog(null); }}
        onSubmit={(reason) => actions.reject.mutate({ version: content.version, reason }, { onSuccess: done("Content rejected.") })} />}
      {dialog === "schedule" && <ScheduleDialog content={content} onClose={() => setDialog(null)} />}
    </>
  );
}

function NoteDialog({ title, label, confirmLabel, required, danger, warning, busy, error, onSubmit, onClose }: {
  title: string; label: string; confirmLabel: string; required: boolean; danger?: boolean; warning?: string; busy: boolean; error: unknown; onSubmit: (text: string) => void; onClose: () => void;
}) {
  const [text, setText] = useState("");
  const submit = (e: FormEvent) => { e.preventDefault(); if (!required || text.trim()) onSubmit(text.trim()); };
  return (
    <Dialog open title={title} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button type="submit" form="note-form" variant={danger ? "danger" : "primary"} busy={busy} disabled={required && !text.trim()}>{confirmLabel}</Button></>}>
      <form id="note-form" className="form" onSubmit={submit}>
        {warning && <Notice tone="warning">{warning}</Notice>}
        <TextArea label={label} rows={3} required={required} maxLength={1000} value={text} onChange={(e) => setText(e.target.value)} />
        {error ? <Notice tone="danger">{errorMessage(error)}</Notice> : null}
      </form>
    </Dialog>
  );
}

function ScheduleDialog({ content, onClose }: { content: ContentDetail; onClose: () => void }) {
  const scope = useScope();
  const toast = useToast();
  const channels = useChannels(scope);
  const schedule = useSchedule(scope);
  const key = useSubmitKey();
  const usable = useMemo(() => (channels.data ?? []).filter((c) => c.status === "active" && (content.channel === "generic" || c.provider === content.channel)), [channels.data, content.channel]);
  const [channelId, setChannelId] = useState("");
  const [mode, setMode] = useState<"now" | "later">("later");
  const [when, setWhen] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (!channelId && usable[0]) setChannelId(usable[0].id); }, [usable, channelId]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    let iso: string | null = null;
    if (mode === "later") {
      iso = localToUtcIso(when);
      if (!iso) return setError("Choose a date and time.");
      if (new Date(iso).getTime() < Date.now() - 60_000) return setError("Choose a time in the future, or publish now.");
    }
    schedule.mutate({ body: { content_id: content.id, channel_id: channelId, scheduled_at: iso }, key: key.get() }, { onSuccess: () => { key.reset(); toast.success(iso ? "Publication scheduled." : "Publication queued."); onClose(); } });
  };

  return (
    <Dialog open title="Schedule publication" onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button type="submit" form="sched-form" variant="primary" busy={schedule.isPending} disabled={!channelId}>{mode === "now" ? "Publish now" : "Schedule"}</Button></>}>
      {channels.isPending ? <Skeleton lines={2} /> : channels.isError ? <ErrorState error={channels.error} onRetry={() => void channels.refetch()} /> : usable.length === 0 ? (
        <EmptyState title="No active channel connected">Connect a {content.channel === "generic" ? "" : `${content.channel} `}account under <Link to="/settings/channels" onClick={onClose}>Settings, Channels</Link> first.</EmptyState>
      ) : (
        <form id="sched-form" className="form" onSubmit={submit}>
          <SelectField label="Channel" value={channelId} onChange={(e) => setChannelId(e.target.value)}>
            {usable.map((c) => <option key={c.id} value={c.id}>{c.display_name || c.account_handle || c.provider} ({c.provider})</option>)}
          </SelectField>
          <fieldset className="radios">
            <legend>When</legend>
            <label className="check"><input type="radio" name="when" checked={mode === "now"} onChange={() => setMode("now")} /> Publish now</label>
            <label className="check"><input type="radio" name="when" checked={mode === "later"} onChange={() => setMode("later")} /> Schedule for a date and time</label>
          </fieldset>
          {mode === "later" && <TextField label="Date and time (your local time)" type="datetime-local" required value={when} onChange={(e) => setWhen(e.target.value)} hint="Sent to the server as UTC." />}
          {(error || schedule.isError) && <Notice tone="danger">{error ?? errorMessage(schedule.error)}</Notice>}
        </form>
      )}
    </Dialog>
  );
}

function EditorCard({ content, canEdit }: { content: ContentDetail; canEdit: boolean }) {
  const scope = useScope();
  const toast = useToast();
  const { save } = useContentActions(scope, content.id);
  const isThread = content.format === "thread" && content.items.length > 0;
  const [body, setBody] = useState(content.body);
  const [items, setItems] = useState<string[]>(content.items);
  const current = isThread ? items.join("\n\n") : body;
  const dirty = isThread ? items.some((t, i) => t !== content.items[i]) || items.length !== content.items.length : body !== content.body;
  const counter = isThread ? null : counterFor(content.channel, body);
  const overItem = isThread && items.some((t) => counterFor(content.channel, t)?.over);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate({ body: current, version: content.version }, { onSuccess: () => toast.success("Saved as a new version. It now awaits review.") });
  };
  return (
    <Card title={isThread ? "Thread" : "Draft"}>
      <form className="form" onSubmit={submit}>
        {isThread ? (
          <ol className="thread">
            {items.map((text, i) => (
              <li key={i}>
                <TextArea label={`Post ${i + 1} of ${items.length}`} rows={4} readOnly={!canEdit} value={text} onChange={(e) => setItems((a) => a.map((t, j) => (j === i ? e.target.value : t)))} />
                <CounterText counter={counterFor(content.channel, text)} />
              </li>
            ))}
          </ol>
        ) : (
          <>
            <TextArea label="Body" rows={content.format === "article" || content.format === "newsletter" ? 18 : 7} readOnly={!canEdit} value={body} onChange={(e) => setBody(e.target.value)} />
            <CounterText counter={counter} />
          </>
        )}
        {!canEdit && <p className="muted small">Editing is available for draft, in review, approved and rejected content, for members who can write.</p>}
        {canEdit && editReturnsToReview(content.status) && <Notice tone="warning">Saving creates a new version and returns this content to review{content.status === "approved" ? ", so the current approval no longer applies and it must be approved again" : ""}.</Notice>}
        {save.isError && <Notice tone="danger">{errorMessage(save.error)}</Notice>}
        {canEdit && (
          <div className="row">
            <Button type="submit" variant="primary" busy={save.isPending} disabled={!dirty || !current.trim() || !!counter?.over || overItem}>Save changes</Button>
            {(counter?.over || overItem) && <span className="muted small">Shorten the text to fit the channel limit before saving.</span>}
          </div>
        )}
      </form>
    </Card>
  );
}

const CLAIM_TONE = { supported: "success", unsupported: "danger", needs_review: "warning" } as const;
function ClaimsCard({ claims }: { claims: ContentClaim[] }) {
  return (
    <Card title="Claims and evidence">
      {claims.length === 0 ? <p className="muted">No factual claims were extracted from this draft.</p> : (
        <ul className="plain">
          {claims.map((c) => (
            <li key={c.id} className="claim">
              <p><Badge tone={CLAIM_TONE[c.status]}>{c.status.replace("_", " ")}</Badge> {c.text}</p>
              {c.status === "unsupported" && <p className="small warn-text">No evidence was found in the knowledge base. Remove or rewrite this claim, or add a source that supports it.</p>}
              {c.evidence.map((e) => (
                <blockquote key={e.chunk_id} className="quote">
                  {e.quote}
                  <footer className="small"><SourceLink uri={e.source_uri} /></footer>
                </blockquote>
              ))}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function QaCard({ content }: { content: ContentDetail }) {
  return (
    <Card title="Quality checks" actions={<QaBadge status={content.qa.status} />}>
      {content.qa.checks.length === 0 ? <p className="muted">No checks have run yet.</p> : (
        <ul className="plain">
          {content.qa.checks.map((c) => (
            <li key={c.key}><Badge tone={c.status === "pass" ? "success" : c.status === "warn" ? "warning" : "danger"}>{c.status}</Badge> <strong>{c.key.replace(/_/g, " ")}</strong><div className="small muted">{c.message}</div></li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function ApprovalsCard({ content }: { content: ContentDetail }) {
  return (
    <Card title="Review history">
      {content.approvals.length === 0 ? <p className="muted">No review decisions yet.</p> : (
        <ul className="plain">
          {content.approvals.map((a, i) => (
            <li key={i}><Badge tone={a.decision === "approved" ? "success" : "danger"}>{a.decision}</Badge> {a.actor_display ?? "Unknown"}<div className="small muted">{formatDate(a.created_at)}</div>{a.note && <p className="small">{a.note}</p>}</li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function VersionsCard({ content, selected, onSelect }: { content: ContentDetail; selected: string | null; onSelect: (id: string | null) => void }) {
  const versions = [...content.versions].sort((a, b) => b.number - a.number);
  const chosen = versions.find((v) => v.id === selected) ?? null;
  const diff = useMemo(() => (chosen ? diffLines(chosen.body, content.body) : []), [chosen, content.body]);
  return (
    <Card title="Version history">
      {versions.length === 0 ? <p className="muted">No earlier versions.</p> : (
        <>
          <ul className="plain">
            {versions.map((v) => (
              <li key={v.id} className="row">
                <span>Version {v.number} - {v.author_type === "agent" ? "AI draft" : "edited by a person"} - {formatDate(v.created_at)}</span>
                <Button aria-pressed={selected === v.id} onClick={() => onSelect(selected === v.id ? null : v.id)}>{selected === v.id ? "Hide diff" : "Compare with current"}</Button>
              </li>
            ))}
          </ul>
          {chosen && (
            <div className="diff" role="region" aria-label={`Differences between version ${chosen.number} and the current text`}>
              {diff.map((l, i) => <div key={i} className={`diff-${l.kind}`}><span aria-hidden="true">{l.kind === "add" ? "+ " : l.kind === "remove" ? "- " : "  "}</span><span className="sr-only">{l.kind === "add" ? "Added: " : l.kind === "remove" ? "Removed: " : ""}</span>{l.text || " "}</div>)}
            </div>
          )}
        </>
      )}
    </Card>
  );
}

