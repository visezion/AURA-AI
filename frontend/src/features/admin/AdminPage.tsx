import { useState, type FormEvent, type ReactNode } from "react";
import { errorMessage } from "../../api/client";
import { useSubmitKey } from "../../api/useSubmitKey";
import { Dialog } from "../../components/Dialog";
import { Tabs } from "../../components/Tabs";
import { useToast } from "../../components/Toast";
import { BetaRequestsTab, FeedbackTriageTab } from "./BetaAdmin";
import { Badge, Button, Card, EmptyState, ErrorState, formatDate, Notice, PageHeader, SelectField, Skeleton, TextArea, TextField } from "../../components/ui";
import {
  STOP_CAPABILITIES, useAdminAnnouncements, useAdminMutations, useAudit, useBusinessSummary, useDeadLetters, useFlags, useHealth, useStops, useTenants, useUsers,
  type TenantSummary,
} from "./api";

type TabKey = "tenants" | "users" | "flags" | "health" | "business" | "announcements" | "beta" | "feedback" | "audit";

export function AdminPage() {
  const [tab, setTab] = useState<TabKey>("tenants");
  return (
    <>
      <PageHeader title="Platform Admin" description="Operational metadata only. Tenant content is never shown here, and every action is written to the platform audit log." />
      <Tabs label="Admin sections" idPrefix="admin" value={tab} onChange={setTab} tabs={[
        { key: "tenants", label: "Tenants" }, { key: "users", label: "Users" }, { key: "flags", label: "Flags and emergency stop" },
        { key: "health", label: "System health" }, { key: "business", label: "AURA business" }, { key: "announcements", label: "Announcements" }, { key: "beta", label: "Beta requests" }, { key: "feedback", label: "Feedback" }, { key: "audit", label: "Audit log" },
      ]}>
        {tab === "tenants" && <TenantsTab />}
        {tab === "users" && <UsersTab />}
        {tab === "flags" && <FlagsTab />}
        {tab === "health" && <HealthTab />}
        {tab === "business" && <BusinessTab />}
        {tab === "announcements" && <AnnouncementsTab />}
        {tab === "beta" && <BetaRequestsTab />}
        {tab === "feedback" && <FeedbackTriageTab />}
        {tab === "audit" && <AuditTab />}
      </Tabs>
    </>
  );
}

/** Dialog that requires a written reason (3 to 500 characters) before it will submit. */
function ReasonDialog({ title, intro, confirmLabel, danger, busy, error, onClose, onSubmit, children }: {
  title: string; intro: ReactNode; confirmLabel: string; danger?: boolean; busy: boolean; error: unknown; onClose: () => void; onSubmit: (reason: string) => void; children?: ReactNode;
}) {
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (reason.trim().length < 3) return setProblem("Give a reason of at least 3 characters. It is recorded in the audit log.");
    setProblem(null);
    onSubmit(reason.trim());
  };
  return (
    <Dialog open title={title} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button variant={danger ? "danger" : "primary"} type="submit" form="reason-form" busy={busy}>{confirmLabel}</Button></>}>
      <form id="reason-form" className="form" onSubmit={submit} noValidate>
        <div>{intro}</div>
        {children}
        <TextArea label="Reason (required)" rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} error={problem} />
        {error ? <Notice tone="danger">{errorMessage(error)}</Notice> : null}
      </form>
    </Dialog>
  );
}

function Pager({ offset, limit, total, onChange }: { offset: number; limit: number; total: number; onChange: (n: number) => void }) {
  return (
    <nav className="pager" aria-label="Pages">
      <Button disabled={offset === 0} onClick={() => onChange(Math.max(0, offset - limit))}>Previous</Button>
      <span className="small muted">{total === 0 ? "0" : `${offset + 1} to ${Math.min(offset + limit, total)}`} of {total}</span>
      <Button disabled={offset + limit >= total} onClick={() => onChange(offset + limit)}>Next</Button>
    </nav>
  );
}

const TENANT_TONE: Record<string, "success" | "danger" | "neutral"> = { active: "success", suspended: "danger", archived: "neutral" };

function TenantsTab() {
  const toast = useToast();
  const [q, setQ] = useState("");
  const [applied, setApplied] = useState("");
  const [status, setStatus] = useState("");
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<TenantSummary | null>(null);
  const [action, setAction] = useState<"suspend" | "reactivate" | "plan" | null>(null);
  const [plan, setPlan] = useState("");
  const list = useTenants(applied, status, offset);
  const m = useAdminMutations();
  const err = m.tenantStatus.error ?? m.planOverride.error;
  const close = () => { setAction(null); m.tenantStatus.reset(); m.planOverride.reset(); };

  return (
    <>
      <Card title="Tenants">
        <form className="filters" role="search" onSubmit={(e) => { e.preventDefault(); setOffset(0); setApplied(q.trim()); }}>
          <TextField label="Search name or slug" value={q} onChange={(e) => setQ(e.target.value)} maxLength={100} />
          <SelectField label="Status" value={status} onChange={(e) => { setStatus(e.target.value); setOffset(0); }}>
            <option value="">All</option><option value="active">Active</option><option value="suspended">Suspended</option><option value="archived">Archived</option>
          </SelectField>
          <div style={{ alignSelf: "end" }}><Button type="submit">Search</Button></div>
        </form>
        {list.isPending ? <Skeleton lines={4} label="Loading tenants" /> : list.isError ? <ErrorState error={list.error} onRetry={() => void list.refetch()} title="Could not load tenants" /> : list.data.items.length === 0 ? <EmptyState title="No tenants match">Try a different search.</EmptyState> : (
          <>
            <div className="table-wrap">
              <table>
                <caption className="sr-only">Tenants</caption>
                <thead><tr><th>Tenant</th><th>Status</th><th>Plan</th><th className="num">Workspaces</th><th className="num">Members</th><th>Created</th><th><span className="sr-only">Actions</span></th></tr></thead>
                <tbody>
                  {list.data.items.map((t) => (
                    <tr key={t.tenant_id} aria-selected={selected?.tenant_id === t.tenant_id}>
                      <td><strong>{t.name}</strong><div className="small muted">{t.slug}</div></td>
                      <td><Badge tone={TENANT_TONE[t.status] ?? "neutral"}>{t.status}</Badge></td>
                      <td>{t.plan_code ?? "-"}{t.subscription_status && <div className="small muted">{t.subscription_status}</div>}</td>
                      <td className="num">{t.workspace_count}</td><td className="num">{t.member_count}</td>
                      <td>{formatDate(t.created_at)}</td>
                      <td><Button onClick={() => setSelected(t)} aria-label={`Details for ${t.name}`}>Details</Button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pager offset={offset} limit={list.data.limit} total={list.data.total} onChange={setOffset} />
          </>
        )}
      </Card>
      {selected && (
        <Dialog open title={selected.name} onClose={() => setSelected(null)} footer={<Button onClick={() => setSelected(null)}>Close</Button>}>
          <dl className="kv">
            <dt>Tenant id</dt><dd><code>{selected.tenant_id}</code></dd>
            <dt>Slug</dt><dd>{selected.slug}</dd>
            <dt>Status</dt><dd><Badge tone={TENANT_TONE[selected.status] ?? "neutral"}>{selected.status}</Badge></dd>
            <dt>Plan</dt><dd>{selected.plan_code ?? "-"} ({selected.subscription_status ?? "no subscription"})</dd>
            <dt>Period end</dt><dd>{formatDate(selected.period_end)}</dd>
            <dt>Workspaces / members</dt><dd>{selected.workspace_count} / {selected.member_count}</dd>
          </dl>
          <div className="row-actions" style={{ marginTop: "1rem" }}>
            {selected.status === "active" && <Button variant="danger" onClick={() => setAction("suspend")}>Suspend</Button>}
            {selected.status === "suspended" && <Button variant="primary" onClick={() => setAction("reactivate")}>Reactivate</Button>}
            <Button onClick={() => setAction("plan")}>Override plan</Button>
          </div>
          <p className="small muted">Suspend and reactivate need a support role. Plan override needs super admin.</p>
        </Dialog>
      )}
      {selected && (action === "suspend" || action === "reactivate") && (
        <ReasonDialog title={`${action === "suspend" ? "Suspend" : "Reactivate"} ${selected.name}`} confirmLabel={action === "suspend" ? "Suspend tenant" : "Reactivate tenant"} danger={action === "suspend"} busy={m.tenantStatus.isPending} error={err} onClose={close}
          intro={action === "suspend" ? "Suspending locks every member of this organization out until it is reactivated. Data is kept." : "Members regain access and suspended workspaces are restored."}
          onSubmit={(reason) => m.tenantStatus.mutate({ id: selected.tenant_id, action, reason }, { onSuccess: () => { toast.success(`Tenant ${action === "suspend" ? "suspended" : "reactivated"}.`); close(); setSelected(null); } })} />
      )}
      {selected && action === "plan" && (
        <ReasonDialog title={`Override plan for ${selected.name}`} confirmLabel="Override plan" busy={m.planOverride.isPending} error={err} onClose={close} intro="Changes the plan version of this tenant's subscription immediately, bypassing billing. It is audited as an admin override."
          onSubmit={(reason) => { if (!/^[a-z0-9][a-z0-9_-]*$/.test(plan)) return toast.error("Enter a valid plan code, for example community."); m.planOverride.mutate({ id: selected.tenant_id, plan_code: plan, reason }, { onSuccess: () => { toast.success("Plan overridden."); close(); setSelected(null); } }); }}>
          <TextField label="Plan code" value={plan} onChange={(e) => setPlan(e.target.value)} placeholder="community" />
        </ReasonDialog>
      )}
    </>
  );
}

function UsersTab() {
  const [q, setQ] = useState("");
  const [applied, setApplied] = useState("");
  const [offset, setOffset] = useState(0);
  const list = useUsers(applied, offset);
  return (
    <Card title="Users">
      <p className="muted small">Each search is audited (only the query length is recorded).</p>
      <form className="filters" role="search" onSubmit={(e) => { e.preventDefault(); setOffset(0); setApplied(q.trim()); }}>
        <TextField label="Search email or name" value={q} onChange={(e) => setQ(e.target.value)} maxLength={100} />
        <div style={{ alignSelf: "end" }}><Button type="submit">Search</Button></div>
      </form>
      {list.isPending ? <Skeleton lines={4} label="Loading users" /> : list.isError ? <ErrorState error={list.error} onRetry={() => void list.refetch()} title="Could not load users" /> : list.data.items.length === 0 ? <EmptyState title="No users match">Try a different search.</EmptyState> : (
        <>
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Users</caption>
              <thead><tr><th>User</th><th>Status</th><th className="num">Organizations</th><th>Created</th></tr></thead>
              <tbody>{list.data.items.map((u) => <tr key={u.user_id}><td><strong>{u.display_name}</strong><div className="small muted">{u.email}</div></td><td><Badge tone={u.status === "active" ? "success" : "neutral"}>{u.status}</Badge></td><td className="num">{u.tenant_count}</td><td>{formatDate(u.created_at)}</td></tr>)}</tbody>
            </table>
          </div>
          <Pager offset={offset} limit={list.data.limit} total={list.data.total} onChange={setOffset} />
        </>
      )}
    </Card>
  );
}

function FlagsTab() {
  const toast = useToast();
  const flags = useFlags();
  const stops = useStops();
  const m = useAdminMutations();
  const [flag, setFlag] = useState<{ key: string; enabled: boolean } | null>(null);
  const [engage, setEngage] = useState(false);
  const [capability, setCapability] = useState<string>("all");
  const [release, setRelease] = useState<{ capability: string } | null>(null);
  return (
    <>
      <Card title="Platform emergency stop">
        <p className="muted">A platform stop halts the chosen capability for every tenant at once. Use it only for incidents. Unknown state is treated as stopped.</p>
        {stops.isPending ? <Skeleton lines={2} label="Loading stops" /> : stops.isError ? <ErrorState error={stops.error} onRetry={() => void stops.refetch()} title="Could not load stops" /> : stops.data.length === 0 ? <Notice tone="success">No platform stop is engaged.</Notice> : (
          <ul className="plain">{stops.data.map((s) => <li key={s.id}><Notice tone="danger"><strong>{s.capability}</strong> stopped since {formatDate(s.engaged_at)}: {s.reason} <Button onClick={() => setRelease({ capability: s.capability })} aria-label={`Release ${s.capability} stop`}>Release</Button></Notice></li>)}</ul>
        )}
        <Button variant="danger" onClick={() => setEngage(true)}>Engage emergency stop</Button>
      </Card>
      <Card title="Feature flags">
        {flags.isPending ? <Skeleton lines={3} label="Loading flags" /> : flags.isError ? <ErrorState error={flags.error} onRetry={() => void flags.refetch()} title="Could not load flags" /> : flags.data.length === 0 ? <p className="muted">No flags defined.</p> : (
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Feature flags</caption>
              <thead><tr><th>Flag</th><th>State</th><th>Source</th><th>Updated</th><th><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>{flags.data.map((f) => <tr key={f.key}><td><code>{f.key}</code></td><td><Badge tone={f.enabled ? "success" : "neutral"}>{f.enabled ? "on" : "off"}</Badge></td><td>{f.source}</td><td>{formatDate(f.updated_at)}</td><td><Button onClick={() => setFlag({ key: f.key, enabled: !f.enabled })} aria-label={`Turn ${f.key} ${f.enabled ? "off" : "on"}`}>Turn {f.enabled ? "off" : "on"}</Button></td></tr>)}</tbody>
            </table>
          </div>
        )}
      </Card>
      {flag && <ReasonDialog title={`Turn ${flag.key} ${flag.enabled ? "on" : "off"}`} confirmLabel="Apply" busy={m.flag.isPending} error={m.flag.error} onClose={() => { setFlag(null); m.flag.reset(); }} intro="This platform-wide flag change needs super admin and is audited."
        onSubmit={(reason) => m.flag.mutate({ ...flag, reason }, { onSuccess: () => { toast.success("Flag updated."); setFlag(null); } })} />}
      {engage && <ReasonDialog title="Engage platform emergency stop" confirmLabel="Engage stop" danger busy={m.stop.isPending} error={m.stop.error} onClose={() => { setEngage(false); m.stop.reset(); }} intro="This takes effect for all tenants immediately."
        onSubmit={(reason) => m.stop.mutate({ capability, reason, release: false }, { onSuccess: () => { toast.success("Emergency stop engaged."); setEngage(false); } })}>
        <SelectField label="Capability" value={capability} onChange={(e) => setCapability(e.target.value)}>{STOP_CAPABILITIES.map((c) => <option key={c} value={c}>{c}</option>)}</SelectField>
      </ReasonDialog>}
      {release && <ReasonDialog title={`Release ${release.capability} stop`} confirmLabel="Release stop" busy={m.stop.isPending} error={m.stop.error} onClose={() => { setRelease(null); m.stop.reset(); }} intro="Normal operation resumes for all tenants."
        onSubmit={(reason) => m.stop.mutate({ capability: release.capability, reason, release: true }, { onSuccess: () => { toast.success("Stop released."); setRelease(null); } })} />}
    </>
  );
}

const NOT_TRACKED_LABELS: Record<string, string> = { beta_requests: "Beta requests", revenue: "Revenue", organization_activity: "Per-organization activity" };

function BusinessTab() {
  const [days, setDays] = useState(30);
  const q = useBusinessSummary(days);
  const tile = (label: string, value: number, hint?: string) => (
    <div className="stat" key={label}><span className="stat-label">{label}</span><span className="stat-value">{value}</span>{hint && <span className="muted small">{hint}</span>}</div>
  );
  return (
    <Card title="AURA business" actions={
      <SelectField label="Period" value={String(days)} onChange={(e) => setDays(Number(e.target.value))}><option value="7">Last 7 days</option><option value="30">Last 30 days</option><option value="90">Last 90 days</option></SelectField>
    }>
      {q.isPending ? <Skeleton lines={4} label="Loading business summary" /> : q.isError ? <ErrorState error={q.error} onRetry={() => void q.refetch()} title="Could not load the business summary" /> : (
        <>
          <p className="muted small">Counts only, from platform records. No tenant content is read.</p>
          <div className="stats">
            {tile("Organizations", q.data.organizations_total, `${q.data.organizations_active} active, ${q.data.organizations_suspended} suspended`)}
            {tile("New organizations", q.data.organizations_created_in_period, `in the last ${days} days`)}
            {tile("Workspaces", q.data.workspaces_total)}
            {tile("Members", q.data.members_total, `${q.data.members_joined_in_period} joined in the last ${days} days`)}
            {tile("Trial subscriptions", q.data.subscriptions_trial)}
            {tile("Active subscriptions", q.data.subscriptions_active)}
            {tile("With a payment provider subscription", q.data.subscriptions_with_provider)}
            {tile("Grace, suspended or expired", q.data.subscriptions_grace + q.data.subscriptions_suspended + q.data.subscriptions_expired)}
          </div>
          <p className="small muted">Not tracked: {q.data.not_tracked.map((k) => NOT_TRACKED_LABELS[k] ?? k).join(", ")}.</p>
        </>
      )}
    </Card>
  );
}

function HealthTab() {
  const toast = useToast();
  const health = useHealth();
  const dead = useDeadLetters();
  const m = useAdminMutations();
  const up = (v: string) => <Badge tone={v === "up" ? "success" : "danger"}>{v}</Badge>;
  return (
    <>
      <Card title="System health">
        {health.isPending ? <Skeleton lines={3} label="Loading health" /> : health.isError ? <ErrorState error={health.error} onRetry={() => void health.refetch()} title="Could not load health" /> : (
          <div className="stats">
            <div className="stat"><span className="stat-label">Database</span><span className="stat-value">{up(health.data.database)}</span></div>
            <div className="stat"><span className="stat-label">Valkey</span><span className="stat-value">{up(health.data.valkey)}</span></div>
            <div className="stat"><span className="stat-label">Queued jobs</span><span className="stat-value">{health.data.queue.queued}</span><span className="muted small">Oldest waiting {health.data.queue.oldest_queued_seconds}s</span></div>
            <div className="stat"><span className="stat-label">Running / failed</span><span className="stat-value">{health.data.queue.running} / {health.data.queue.failed}</span></div>
            <div className="stat"><span className="stat-label">Dead letters</span><span className="stat-value">{health.data.dead_letters}</span></div>
            <div className="stat"><span className="stat-label">Worker heartbeat</span><span className="stat-value muted">{health.data.worker_heartbeat_at ? formatDate(health.data.worker_heartbeat_at) : "No heartbeat"}</span></div>
          </div>
        )}
        <p className="small muted">Refreshes every 15 seconds.</p>
      </Card>
      <Card title="Dead-letter jobs">
        {dead.isPending ? <Skeleton lines={3} label="Loading jobs" /> : dead.isError ? <ErrorState error={dead.error} onRetry={() => void dead.refetch()} title="Could not load dead-letter jobs" /> : dead.data.length === 0 ? <EmptyState title="No dead-letter jobs">Jobs that exhaust their retries appear here. Payloads are never shown.</EmptyState> : (
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Dead-letter jobs</caption>
              <thead><tr><th>Type</th><th>Tenant</th><th className="num">Attempts</th><th>Last error</th><th>Finished</th><th><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>{dead.data.map((j) => (
                <tr key={j.job_id}>
                  <td>{j.job_type}</td><td><code className="small">{j.tenant_id.slice(0, 8)}</code></td><td className="num">{j.attempts}</td><td>{j.last_error_code ?? "-"}</td><td>{formatDate(j.finished_at)}</td>
                  <td><Button busy={m.retry.isPending && m.retry.variables === j.job_id} onClick={() => m.retry.mutate(j.job_id, { onSuccess: () => toast.success("Job re-queued."), onError: (e) => toast.error(errorMessage(e)) })} aria-label={`Retry ${j.job_type} job`}>Retry</Button></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}

const SEV_TONE = { info: "info", warning: "warning", critical: "danger" } as const;

function AnnouncementsTab() {
  const toast = useToast();
  const key = useSubmitKey();
  const list = useAdminAnnouncements();
  const m = useAdminMutations();
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [severity, setSeverity] = useState("info");
  const [starts, setStarts] = useState("");
  const [ends, setEnds] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim() || !body.trim()) return setProblem("Title and message are required.");
    const s = starts ? new Date(starts) : null;
    const e = ends ? new Date(ends) : null;
    if (s && e && e <= s) return setProblem("The end must be after the start.");
    setProblem(null);
    m.announce.mutate({ body: { title: title.trim(), body: body.trim(), severity, starts_at: s?.toISOString(), ends_at: e?.toISOString() }, key: key.get() }, { onSuccess: () => { key.reset(); toast.success("Announcement published."); setCreating(false); setTitle(""); setBody(""); setStarts(""); setEnds(""); } });
  };
  return (
    <Card title="Announcements" actions={<Button variant="primary" onClick={() => setCreating(true)}>New announcement</Button>}>
      <p className="muted">Active announcements are shown as a banner to every signed-in user. Creating one needs super admin.</p>
      {list.isPending ? <Skeleton lines={3} label="Loading announcements" /> : list.isError ? <ErrorState error={list.error} onRetry={() => void list.refetch()} title="Could not load announcements" /> : list.data.length === 0 ? <EmptyState title="No announcements">Create one to notify all users, for example about planned maintenance.</EmptyState> : (
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Announcements</caption>
            <thead><tr><th>Announcement</th><th>Severity</th><th>Starts</th><th>Ends</th></tr></thead>
            <tbody>{list.data.map((a) => <tr key={a.id}><td><strong>{a.title}</strong><div className="small muted" style={{ whiteSpace: "pre-wrap" }}>{a.body}</div></td><td><Badge tone={SEV_TONE[a.severity]}>{a.severity}</Badge></td><td>{formatDate(a.starts_at)}</td><td>{a.ends_at ? formatDate(a.ends_at) : "No end"}</td></tr>)}</tbody>
          </table>
        </div>
      )}
      {creating && (
        <Dialog open title="New announcement" onClose={() => { setCreating(false); m.announce.reset(); }} footer={<><Button onClick={() => setCreating(false)}>Cancel</Button><Button variant="primary" type="submit" form="announce-form" busy={m.announce.isPending}>Publish</Button></>}>
          <form id="announce-form" className="form" onSubmit={submit} noValidate>
            <TextField label="Title" required maxLength={160} value={title} onChange={(e) => setTitle(e.target.value)} />
            <TextArea label="Message" required rows={4} maxLength={2000} value={body} onChange={(e) => setBody(e.target.value)} />
            <SelectField label="Severity" value={severity} onChange={(e) => setSeverity(e.target.value)}><option value="info">Info</option><option value="warning">Warning</option><option value="critical">Critical</option></SelectField>
            <div className="grid-2">
              <TextField label="Starts (optional, local time)" type="datetime-local" value={starts} onChange={(e) => setStarts(e.target.value)} />
              <TextField label="Ends (optional, local time)" type="datetime-local" value={ends} onChange={(e) => setEnds(e.target.value)} />
            </div>
            {problem && <Notice tone="danger">{problem}</Notice>}
            {m.announce.isError && <Notice tone="danger">{errorMessage(m.announce.error)}</Notice>}
          </form>
        </Dialog>
      )}
    </Card>
  );
}

function AuditTab() {
  const q = useAudit();
  return (
    <Card title="Platform audit log">
      {q.isPending ? <Skeleton lines={5} label="Loading audit log" /> : q.isError ? <ErrorState error={q.error} onRetry={() => void q.refetch()} title="Could not load the audit log" /> : q.data.length === 0 ? <EmptyState title="No audit entries yet">Admin actions are recorded here.</EmptyState> : (
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Platform audit log, latest 200 entries</caption>
            <thead><tr><th>When</th><th>Actor role</th><th>Action</th><th>Resource</th><th>Tenant</th><th>Reason</th></tr></thead>
            <tbody>{q.data.map((e) => <tr key={e.id}><td>{formatDate(e.created_at)}</td><td>{e.actor_role}</td><td><code>{e.action}</code></td><td>{e.resource_type}{e.resource_id ? <div className="small muted">{e.resource_id}</div> : null}</td><td>{e.target_tenant_id ? <code className="small">{e.target_tenant_id.slice(0, 8)}</code> : "-"}</td><td style={{ whiteSpace: "pre-wrap" }}>{e.reason ?? "-"}</td></tr>)}</tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
