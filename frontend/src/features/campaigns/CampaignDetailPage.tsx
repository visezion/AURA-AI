import { ArrowLeft, Archive, Pause, Pencil, Play, Sparkles } from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useParams } from "react-router-dom";
import { errorMessage } from "../../api/client";
import { useSubmitKey } from "../../api/useSubmitKey";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Dialog } from "../../components/Dialog";
import { Tabs } from "../../components/Tabs";
import { useToast } from "../../components/Toast";
import { UsageBar } from "../../components/charts";
import { Badge, Button, Card, EmptyState, ErrorState, formatDate, Notice, PageHeader, Skeleton, Switch, TextField } from "../../components/ui";
import { useScope, useTenancy } from "../../tenancy/TenancyProvider";
import { useQueryClient } from "@tanstack/react-query";
import { useAgentRun } from "../content/api";
import { canWriteContent, localToUtcIso, runCodeMessage } from "../content/logic";
import { useProducts } from "../products/api";
import { CampaignFormDialog } from "./CampaignsPage";
import { campaignKeys, CAMPAIGN_CHANNELS, isEditableStatus, STATUS_TONE, useCampaign, useCampaignTransition, usePerformance, useRequestStrategy, useSaveAutomation, useSlotAction, useUpdateCampaign, useCycles, type Autonomy, type CampaignChannel, type CampaignDetail, type Slot, type SlotStatus } from "./api";

type TabKey = "overview" | "plan" | "automation" | "performance";
const SLOT_TONE: Record<SlotStatus, "neutral" | "success" | "warning" | "danger" | "info"> = { planned: "neutral", drafted: "info", approved: "success", scheduled: "info", published: "success", skipped: "warning" };

export function CampaignDetailPage() {
  const { campaignId = "" } = useParams();
  const scope = useScope();
  const query = useCampaign(scope, campaignId);
  if (query.isPending) return <Skeleton lines={6} label="Loading campaign" />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} title="Could not load campaign" />;
  return <Detail campaign={query.data} />;
}

function Detail({ campaign }: { campaign: CampaignDetail }) {
  const scope = useScope();
  const toast = useToast();
  const [tab, setTab] = useState<TabKey>("overview");
  const [editing, setEditing] = useState(false);
  const [confirm, setConfirm] = useState<"activate" | "pause" | "archive" | null>(null);
  const transition = useCampaignTransition(scope, campaign.id);
  const products = useProducts(scope, "active");
  const productList = useMemo(() => products.data?.pages.flatMap((p) => p.items) ?? [], [products.data]);
  const productName = productList.find((p) => p.id === campaign.product_id)?.name;
  const canWrite = canWriteContent(scope.role) && campaign.status !== "archived";
  const canEdit = canWrite && isEditableStatus(campaign.status);

  const COPY = {
    activate: { title: "Activate campaign", confirm: "Activate", body: "Activation starts the automated cycle: slots in the look-ahead window are drafted by the Content Agent, and what happens next depends on the Automation level. You become the accountable user for this campaign." },
    pause: { title: "Pause campaign", confirm: "Pause", body: "Pausing stops drafting and scheduling for new slots. Content that is already scheduled stays scheduled; cancel it from the Publishing Calendar if needed." },
    archive: { title: "Archive campaign", confirm: "Archive", body: "Archived campaigns cannot be activated or edited again. Existing content and publications are kept." },
  } as const;

  const run = () => {
    if (!confirm) return;
    transition.mutate({ action: confirm, version: campaign.version }, { onSuccess: () => { toast.success(`Campaign ${confirm === "activate" ? "activated" : confirm === "pause" ? "paused" : "archived"}.`); setConfirm(null); } });
  };

  return (
    <>
      <p><Link to="/campaigns" className="back"><ArrowLeft size={14} aria-hidden="true" /> All campaigns</Link></p>
      <PageHeader
        title={campaign.name}
        description={`${productName ?? "Product"} / ${campaign.objective}`}
        actions={
          <>
            <Badge tone={STATUS_TONE[campaign.status]}>{campaign.status}</Badge>
            {canEdit && <Button onClick={() => setEditing(true)}><Pencil size={16} aria-hidden="true" /> Edit</Button>}
            {canWrite && (campaign.status === "draft" || campaign.status === "paused") && <Button variant="primary" onClick={() => setConfirm("activate")}><Play size={16} aria-hidden="true" /> Activate</Button>}
            {canWrite && campaign.status === "active" && <Button onClick={() => setConfirm("pause")}><Pause size={16} aria-hidden="true" /> Pause</Button>}
            {canWrite && <Button variant="danger" onClick={() => setConfirm("archive")}><Archive size={16} aria-hidden="true" /> Archive</Button>}
          </>
        }
      />
      {campaign.status === "paused" && campaign.paused_reason && (
        <Notice tone="warning">Paused: {campaign.paused_reason === "manual" ? "paused manually" : `${campaign.paused_reason.replace(/_/g, " ")} (automatic safeguard)`}. Review the plan and automation settings, then activate again.</Notice>
      )}
      <Tabs label="Campaign sections" idPrefix="campaign" value={tab} onChange={setTab} tabs={[{ key: "overview", label: "Overview" }, { key: "plan", label: "Plan" }, { key: "automation", label: "Autopilot" }, { key: "performance", label: "Performance" }]}>
        {tab === "overview" && <Overview campaign={campaign} canWrite={canWrite} canEdit={canEdit} />}
        {tab === "plan" && <PlanTab campaign={campaign} canWrite={canWrite} />}
        {tab === "automation" && <AutomationTab campaign={campaign} canWrite={canWrite} />}
        {tab === "performance" && <PerformanceTab campaign={campaign} />}
      </Tabs>
      {confirm && (
        <ConfirmDialog open title={COPY[confirm].title} confirmLabel={COPY[confirm].confirm} danger={confirm === "archive"} busy={transition.isPending} error={transition.error} onConfirm={run} onClose={() => { setConfirm(null); transition.reset(); }}>
          <p>{COPY[confirm].body}</p>
        </ConfirmDialog>
      )}
      {editing && <CampaignFormDialog products={productList} campaign={campaign} onClose={() => setEditing(false)} />}
    </>
  );
}

function Overview({ campaign, canWrite, canEdit }: { campaign: CampaignDetail; canWrite: boolean; canEdit: boolean }) {
  const scope = useScope();
  const toast = useToast();
  const qc = useQueryClient();
  const key = useSubmitKey();
  const [runId, setRunId] = useState<string | null>(null);
  const request = useRequestStrategy(scope, campaign.id);
  const run = useAgentRun(scope, runId);
  const update = useUpdateCampaign(scope, campaign.id);
  const status = run.data?.status;
  const running = !!runId && (!status || status === "queued" || status === "running");
  useEffect(() => {
    if (status === "succeeded") void qc.invalidateQueries({ queryKey: campaignKeys.all(scope) });
  }, [status, qc, scope]);
  const proposal = campaign.strategy;

  const start = () => request.mutate(key.get(), { onSuccess: (r) => { key.reset(); setRunId(r.run_id); } });
  const apply = () => {
    if (!proposal) return;
    const cadence: Partial<Record<CampaignChannel, number>> = {};
    for (const c of campaign.channels) { const v = proposal.cadence[c]; if (v) cadence[c] = v; }
    update.mutate({ version: campaign.version, key_messages: proposal.key_messages, cadence }, { onSuccess: () => toast.success("Proposed messages and cadence applied.") });
  };

  return (
    <>
      <Card title="Brief">
        <dl className="kv">
          <dt>Dates</dt><dd>{campaign.start_date}{campaign.end_date ? ` to ${campaign.end_date}` : " (open ended)"}</dd>
          <dt>Channels</dt><dd>{campaign.channels.map((c) => `${c}${campaign.cadence[c] ? ` (${campaign.cadence[c]}/week)` : " (no cadence)"}`).join(", ")}</dd>
          <dt>Audience</dt><dd>{campaign.audience_notes || <span className="muted">Not set</span>}</dd>
          <dt>Key messages</dt><dd>{campaign.key_messages.length ? <ul className="plain left">{campaign.key_messages.map((m) => <li key={m}>{m}</li>)}</ul> : <span className="muted">None yet. Run a strategy to get proposals.</span>}</dd>
          <dt>Themes</dt><dd>{campaign.themes.length ? campaign.themes.map((t) => `${t.name} (weight ${t.weight})`).join(", ") : <span className="muted">None yet</span>}</dd>
          <dt>Success targets</dt><dd>{Object.keys(campaign.success_metrics).length ? Object.entries(campaign.success_metrics).map(([k, v]) => `${v} ${k}`).join(", ") : <span className="muted">None set</span>}</dd>
          <dt>Budget</dt><dd>None. AURA does not manage ad spend.</dd>
          <dt>Last cycle</dt><dd>{formatDate(campaign.last_cycle_at)}</dd>
        </dl>
      </Card>
      <Card title="Strategy" actions={canWrite ? <Button variant="primary" busy={request.isPending || running} onClick={start}><Sparkles size={16} aria-hidden="true" /> {proposal ? "Run strategy again" : "Run strategy"}</Button> : undefined}>
        <p className="muted">The Marketing Director reads the product profile, knowledge base and any collected engagement, then proposes messages, themes and cadence. It only suggests: nothing is published by running a strategy.</p>
        {request.isError && <Notice tone="danger">{errorMessage(request.error)}</Notice>}
        {runId && (
          <div aria-live="polite">
            {running && <><Skeleton lines={2} label="Running strategy" /><p>{status === "running" ? "Drafting a strategy..." : "Waiting to start..."}</p></>}
            {run.isError && <Notice tone="danger">{errorMessage(run.error)}</Notice>}
            {status === "failed" && <Notice tone="danger">The strategy run failed{run.data?.error_code ? ` (${run.data.error_code})` : ""}. Check AI provider settings and try again.</Notice>}
            {status === "blocked" && <Notice tone="warning">{runCodeMessage(run.data?.error_code).replace("Generation", "The strategy run")}</Notice>}
            {status === "cancelled" && <Notice tone="warning">The strategy run was cancelled.</Notice>}
            {status === "succeeded" && <Notice tone="success">Strategy ready. See the proposal below.</Notice>}
          </div>
        )}
        {proposal ? (
          <div className="form">
            <p className="small muted">Generated {formatDate(proposal.generated_at)}.</p>
            <Notice tone={proposal.data_assessment.sufficient ? "success" : "info"}>
              <strong>Data assessment: {proposal.data_assessment.sufficient ? "enough observed data" : "not enough observed data"}.</strong> {proposal.data_assessment.notes}
            </Notice>
            <div><h3>Proposed key messages</h3><ul className="plain left">{proposal.key_messages.map((m) => <li key={m}>{m}</li>)}</ul></div>
            <div><h3>Proposed themes</h3><ul className="plain left">{proposal.themes.map((t) => <li key={t.name}><strong>{t.name}</strong>: {t.rationale}</li>)}</ul></div>
            <div><h3>Proposed cadence</h3><p>{Object.entries(proposal.cadence).map(([c, n]) => `${c}: ${n}/week`).join(", ") || "No changes proposed."}</p></div>
            <p className="small muted">Messages, themes and cadence are only filled in automatically where the campaign had none. Apply replaces this campaign's key messages and cadence with the proposal.</p>
            {canEdit && <div><Button busy={update.isPending} onClick={apply}>Apply proposed messages and cadence</Button></div>}
            {update.isError && <Notice tone="danger">{errorMessage(update.error)}</Notice>}
          </div>
        ) : !runId && <EmptyState title="No strategy yet">{canWrite ? "Run a strategy to get proposed key messages, themes and a cadence." : "Someone with write access can run a strategy."}</EmptyState>}
      </Card>
    </>
  );
}

function PlanTab({ campaign, canWrite }: { campaign: CampaignDetail; canWrite: boolean }) {
  const scope = useScope();
  const toast = useToast();
  const action = useSlotAction(scope, campaign.id);
  const [skipping, setSkipping] = useState<Slot | null>(null);
  const [moving, setMoving] = useState<Slot | null>(null);
  const days = useMemo(() => {
    const map = new Map<string, Slot[]>();
    for (const s of [...campaign.plan].sort((a, b) => a.planned_at.localeCompare(b.planned_at))) {
      const day = new Date(s.planned_at).toLocaleDateString(undefined, { weekday: "long", year: "numeric", month: "long", day: "numeric" });
      map.set(day, [...(map.get(day) ?? []), s]);
    }
    return [...map.entries()];
  }, [campaign.plan]);
  const editable = (s: Slot) => canWrite && ["planned", "drafted", "approved"].includes(s.status);

  return (
    <Card title="Plan">
      {campaign.plan.length === 0 ? (
        <EmptyState title="No planned slots yet">Slots are generated for the look-ahead window once the campaign is active and has a cadence. Running a strategy also generates them.</EmptyState>
      ) : (
        <>
          <p className="muted small">Times are shown in your local time zone. Up to 200 slots are listed.</p>
          {days.map(([day, slots]) => (
            <section key={day} aria-label={day}>
              <h3 className="agenda-day">{day}</h3>
              {slots.map((s) => (
                <div className="slot" key={s.id}>
                  <div className="slot-main">
                    <span><strong>{new Date(s.planned_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</strong> {s.channel} / {s.format}{s.theme ? ` / ${s.theme}` : ""}</span>
                    <span className="row-actions small">
                      {s.content_asset_id && <Link to={`/content/${s.content_asset_id}`}>Open content</Link>}
                      {s.publication_id && <Link to="/calendar">See in calendar</Link>}
                      {s.error_code && <span className="muted">Reason: {s.error_code.replace(/_/g, " ")}</span>}
                    </span>
                  </div>
                  <div className="row-actions">
                    <Badge tone={SLOT_TONE[s.status]}>{s.status}</Badge>
                    {editable(s) && <Button onClick={() => setMoving(s)} aria-label={`Reschedule ${s.channel} slot on ${day}`}>Reschedule</Button>}
                    {editable(s) && <Button onClick={() => setSkipping(s)} aria-label={`Skip ${s.channel} slot on ${day}`}>Skip</Button>}
                  </div>
                </div>
              ))}
            </section>
          ))}
        </>
      )}
      {skipping && (
        <ConfirmDialog open title="Skip this slot" confirmLabel="Skip slot" danger busy={action.isPending} error={action.error} onClose={() => { setSkipping(null); action.reset(); }}
          onConfirm={() => action.mutate({ slot: skipping, action: "skip" }, { onSuccess: () => { toast.success("Slot skipped."); setSkipping(null); } })}>
          <p>The {skipping.channel} slot planned for {formatDate(skipping.planned_at)} will not be drafted or published. This cannot be undone.</p>
        </ConfirmDialog>
      )}
      {moving && <RescheduleDialog slot={moving} campaign={campaign} busy={action.isPending} error={action.error} onClose={() => { setMoving(null); action.reset(); }}
        onSubmit={(iso) => action.mutate({ slot: moving, action: "reschedule", planned_at: iso }, { onSuccess: () => { toast.success("Slot rescheduled."); setMoving(null); } })} />}
    </Card>
  );
}

function RescheduleDialog({ slot, campaign, busy, error, onClose, onSubmit }: { slot: Slot; campaign: CampaignDetail; busy: boolean; error: unknown; onClose: () => void; onSubmit: (iso: string) => void }) {
  const [value, setValue] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const iso = localToUtcIso(value);
    if (!iso) return setProblem("Choose a date and time.");
    if (new Date(iso) <= new Date()) return setProblem("Choose a time in the future.");
    onSubmit(iso);
  };
  return (
    <Dialog open title="Reschedule slot" onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" form="slot-form" busy={busy}>Reschedule</Button></>}>
      <form id="slot-form" className="form" onSubmit={submit} noValidate>
        <p>{slot.channel} slot currently planned for {formatDate(slot.planned_at)}. It must stay within {campaign.start_date}{campaign.end_date ? ` and ${campaign.end_date}` : " and later"}.</p>
        <TextField label="New date and time (your local time)" type="datetime-local" required value={value} onChange={(e) => setValue(e.target.value)} error={problem} />
        {error ? <Notice tone="danger">{errorMessage(error)}</Notice> : null}
      </form>
    </Dialog>
  );
}

type Mode = "ask" | "auto";

const OUTCOME_TONE: Record<string, "neutral" | "success" | "warning" | "danger" | "info"> = { completed: "success", skipped: "neutral", failed: "danger", paused: "warning" };

/** One-line, human description of a cycle summary counter set. */
export function cycleLine(summary: Record<string, unknown>): string {
  const labels: [string, string][] = [["drafted", "drafted"], ["submitted", "sent for approval"], ["auto_approved", "auto-approved"], ["scheduled", "scheduled"], ["published", "published"], ["failures", "failed"], ["qa_failed", "failed quality checks"]];
  const parts = labels.flatMap(([key, text]) => (typeof summary[key] === "number" && (summary[key] as number) > 0 ? [`${summary[key]} ${text}`] : []));
  return parts.length ? parts.join(", ") : "Nothing needed doing";
}

function AutomationTab({ campaign, canWrite }: { campaign: CampaignDetail; canWrite: boolean }) {
  const scope = useScope();
  const { isAdmin } = useTenancy();
  const toast = useToast();
  const policy = campaign.automation;
  const save = useSaveAutomation(scope, campaign.id);
  const cycles = useCycles(scope, campaign.id);
  const [on, setOn] = useState(policy.autonomy_level !== "manual");
  const [mode, setMode] = useState<Mode>(policy.autonomy_level === "autopilot" ? "auto" : "ask");
  const [cap, setCap] = useState(String(policy.daily_cap_per_channel));
  const [allowed, setAllowed] = useState<CampaignChannel[]>(policy.allowed_channels);
  const [confirming, setConfirming] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const level: Autonomy = !on ? "manual" : mode === "auto" ? "autopilot" : "assisted";
  const dirty = level !== policy.autonomy_level || (level === "autopilot" && (Number(cap) !== policy.daily_cap_per_channel || allowed.join() !== policy.allowed_channels.join()));
  const channelsForAutopilot = CAMPAIGN_CHANNELS.filter((c) => campaign.channels.includes(c));

  const doSave = () =>
    save.mutate({ autonomy_level: level, daily_cap_per_channel: Number(cap), allowed_channels: allowed, version: policy.version }, { onSuccess: () => { toast.success("Autopilot settings saved."); setConfirming(false); } });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const n = Number(cap);
    if (!Number.isInteger(n) || n < 0 || n > 20) return setProblem("The daily limit must be a whole number from 0 to 20.");
    setProblem(null);
    if (level === "autopilot" && policy.autonomy_level !== "autopilot") setConfirming(true);
    else doSave();
  };
  const chooseAuto = () => { setMode("auto"); if (allowed.length === 0) setAllowed(channelsForAutopilot.filter((c) => c === "mastodon" || c === "bluesky")); };

  return (
    <>
      <Card title="Autopilot">
        <form className="form" onSubmit={submit} noValidate>
          <Switch label="Autopilot" checked={on} disabled={!canWrite || (policy.autonomy_level === "autopilot" && !isAdmin)} onChange={(e) => setOn(e.target.checked)} />
          <p className="small muted">{on ? `AURA drafts content for the plan on its own, about every ${campaign.cycle_interval_minutes ?? 60} minutes while the campaign is active.` : "AURA drafts nothing on its own. You create content yourself; the plan is only a guide."}</p>
          {on && (
            <fieldset className="choice-grid" disabled={!canWrite}>
              <legend className="sr-only">What happens to finished drafts</legend>
              <label className="choice">
                <span><input type="radio" name="mode" checked={mode === "ask"} onChange={() => setMode("ask")} /> <strong>Ask me before publishing</strong></span>
                <span className="small muted">Drafts wait in &ldquo;Needs your approval&rdquo;. Nothing goes out until you approve it.</span>
              </label>
              <label className="choice">
                <span><input type="radio" name="mode" checked={mode === "auto"} disabled={!isAdmin} onChange={chooseAuto} /> <strong>Publish automatically within limits</strong></span>
                <span className="small muted">Drafts that pass quality checks and are backed by your knowledge base are approved and scheduled for you.</span>
                {!isAdmin && <span className="small">Only owners and admins can turn this on.</span>}
              </label>
            </fieldset>
          )}
          {on && mode === "auto" && (
            <>
              <TextField label="Most posts per channel per day" type="number" min={0} max={20} value={cap} onChange={(e) => setCap(e.target.value)} disabled={!canWrite} hint="0 to 20. At 0 nothing is auto-approved." error={problem} />
              <fieldset className="field" disabled={!canWrite}>
                <legend>Channels it may publish to</legend>
                <div className="checks">
                  {channelsForAutopilot.map((c) => (
                    <label key={c} className="check"><input type="checkbox" checked={allowed.includes(c)} onChange={() => setAllowed((cur) => (cur.includes(c) ? cur.filter((x) => x !== c) : [...cur, c]))} /> {c}</label>
                  ))}
                </div>
              </fieldset>
              <p className="small muted">It pauses itself after {policy.max_consecutive_failures} failures in a row or {policy.qa_fail_threshold} failed quality checks, and stops at once when an emergency stop is on. Every decision is in the audit log.</p>
            </>
          )}
          {save.isError && !confirming && <Notice tone="danger">{errorMessage(save.error)}</Notice>}
          {canWrite && <div><Button variant="primary" type="submit" busy={save.isPending && !confirming} disabled={!dirty}>Save</Button></div>}
        </form>
        <ConfirmDialog open={confirming} title="Publish automatically?" confirmLabel="Turn on" danger busy={save.isPending} error={save.error} onConfirm={doSave} onClose={() => { setConfirming(false); save.reset(); }}>
          <p>You become the accountable person for what autopilot approves. Posts on {allowed.length ? allowed.join(", ") : "no channels (nothing will be auto-approved)"} may go out without your review, up to {cap} per channel per day.</p>
        </ConfirmDialog>
      </Card>
      <Card title="Runs">
        <p className="small muted">Last run: {campaign.last_cycle_at ? formatDate(campaign.last_cycle_at) : "never"}. Next run: {campaign.status === "active" ? (campaign.next_cycle_at ? formatDate(campaign.next_cycle_at) : "soon") : "when the campaign is active"}.</p>
        {cycles.isPending ? <Skeleton lines={2} label="Loading runs" /> : cycles.isError ? <ErrorState error={cycles.error} onRetry={() => void cycles.refetch()} title="Could not load runs" /> : cycles.data.items.length === 0 ? (
          <p className="muted">No runs yet.</p>
        ) : (
          <ul className="plain">
            {cycles.data.items.map((c) => (
              <li key={c.id}><Badge tone={OUTCOME_TONE[c.outcome] ?? "neutral"}>{c.outcome}</Badge> {formatDate(c.created_at)} - {cycleLine(c.summary)}</li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

function PerformanceTab({ campaign }: { campaign: CampaignDetail }) {
  const scope = useScope();
  const perf = usePerformance(scope, campaign.id);
  if (perf.isPending) return <Skeleton lines={4} label="Loading performance" />;
  if (perf.isError) return <ErrorState error={perf.error} onRetry={() => void perf.refetch()} title="Could not load performance" />;
  const d = perf.data;
  const rows = (map: Record<string, typeof d.totals>) => Object.entries(map);
  return (
    <>
      <Card title="Observed performance" actions={<Badge tone={d.data_sufficient ? "success" : "warning"}>{d.data_sufficient ? "Enough observed data" : "Not enough observed data"}</Badge>}>
        <Notice tone="info">Only engagement that Mastodon and Bluesky have reported is counted (source: {d.source}). Nothing is estimated, and no reach, traffic or signup numbers are claimed here.</Notice>
        {!d.data_sufficient ? (
          <EmptyState title="Not enough observed data yet">No published post of this campaign has collected engagement. Once posts are published and the platforms report likes, reposts and replies, they appear here. Until then the Marketing Director does not claim what works.</EmptyState>
        ) : (
          <>
            <div className="stats">
              <div className="stat"><span className="stat-label">Posts</span><span className="stat-value">{d.totals.posts}</span><span className="muted small">{d.totals.posts_with_metrics} with metrics</span></div>
              <div className="stat"><span className="stat-label">Likes</span><span className="stat-value">{d.totals.likes}</span></div>
              <div className="stat"><span className="stat-label">Reposts</span><span className="stat-value">{d.totals.reposts}</span></div>
              <div className="stat"><span className="stat-label">Replies</span><span className="stat-value">{d.totals.replies}</span></div>
              <div className="stat"><span className="stat-label">Mean engagement per post</span><span className="stat-value">{d.totals.mean_engagement ?? "-"}</span></div>
            </div>
            {[["By channel", rows(d.by_channel)], ["By theme", rows(d.by_theme)]].map(([title, entries]) => (
              (entries as [string, typeof d.totals][]).length > 0 && (
                <div key={title as string} className="table-wrap">
                  <table>
                    <caption>{title as string}</caption>
                    <thead><tr><th>{(title as string) === "By channel" ? "Channel" : "Theme"}</th><th className="num">Posts</th><th className="num">With metrics</th><th className="num">Likes</th><th className="num">Reposts</th><th className="num">Replies</th><th className="num">Mean engagement</th></tr></thead>
                    <tbody>{(entries as [string, typeof d.totals][]).map(([k, b]) => <tr key={k}><td>{k === "null" ? "No theme" : k}</td><td className="num">{b.posts}</td><td className="num">{b.posts_with_metrics}</td><td className="num">{b.likes}</td><td className="num">{b.reposts}</td><td className="num">{b.replies}</td><td className="num">{b.mean_engagement ?? "-"}</td></tr>)}</tbody>
                  </table>
                </div>
              )
            ))}
          </>
        )}
      </Card>
      <Card title="Progress toward success targets">
        {Object.keys(d.targets).length === 0 ? <p className="muted">No success targets are set. Edit the campaign to add targets for likes, reposts or replies.</p> : Object.entries(d.targets).map(([k, t]) => <UsageBar key={k} label={`Total ${k}`} used={t.actual} limit={t.target} unlimited={false} unit="target" />)}
      </Card>
    </>
  );
}
