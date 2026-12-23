import { Activity, Brain, CalendarDays, Check, Info, Inbox, Mail, Settings, ShieldCheck, Zap } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useIdentity } from "../../auth/AuthProvider";
import { formatDate, Skeleton } from "../../components/ui";
import { useScope, useTenancy } from "../../tenancy/TenancyProvider";
import { canWriteContent } from "../content/logic";
import { agentLabel, type AgentRunSummary } from "../oversight/api";
import { AgentRunsDialog } from "../oversight/AgentRuns";
import { ActivateDialog } from "../settings/EmergencySettings";
import { InboxDialog } from "../social/InboxCard";
import { CommandBar } from "./CommandBar";
import { CoreStage, STAGE_ICONS, type StageNode } from "./CoreStage";
import { firstNameOf, formatUsd, greetingFor } from "./greeting";
import { useReducedMotion } from "./motion";
import { friendlyRunReason, pickNotableRun, RUN_CHIP } from "./runReasons";
import { formatCount, useCoreData } from "./useCoreData";

type CoreData = ReturnType<typeof useCoreData>;
type Counted = CoreData["productCount"];

const nodeText = (c: Counted) => (c.value === null ? {} : c.capped ? { text: formatCount(c) } : {});
const nameOf = (label: string, c: Counted, unit = "") => (c.value === null ? `${label}, ${c.error ? "unavailable" : "loading"}` : `${label} (${formatCount(c)}${unit ? ` ${unit}` : ""})`);

function buildNodes(d: CoreData): StageNode[] {
  return [
    { key: "products", label: "Products", to: "/products", icon: STAGE_ICONS.products, value: d.productCount.value, ...nodeText(d.productCount), name: nameOf("Products", d.productCount) },
    { key: "research", label: "Research", to: "/market-intelligence", icon: STAGE_ICONS.research, value: null, chip: d.research, warn: d.research.tone === "warn" || d.research.tone === "bad", name: `Research, ${d.research.label}` },
    { key: "campaigns", label: "Campaigns", to: "/campaigns", icon: STAGE_ICONS.campaigns, value: d.campaignCount.value, ...nodeText(d.campaignCount), name: nameOf("Campaigns", d.campaignCount) },
    { key: "audience", label: "Audience", to: "/leads", icon: STAGE_ICONS.audience, value: d.leadCount.value, unit: "leads", ...nodeText(d.leadCount), name: nameOf("Audience", d.leadCount, "leads") },
    { key: "content", label: "Content", to: "/content", icon: STAGE_ICONS.content, value: d.reviewCount.value, unit: "pending", ...nodeText(d.reviewCount), name: nameOf("Content", d.reviewCount, "pending") },
  ];
}

function RunCard({ run }: { run: AgentRunSummary }) {
  const chip = RUN_CHIP[run.status] ?? { label: run.status, tone: "idle" as const };
  const reason = friendlyRunReason(run.error_code);
  return (
    <div className={`run-card run-${chip.tone}`}>
      <div className="run-top"><span className={`chip chip-${chip.tone}`}>{chip.label}</span><time className="small" dateTime={run.created_at}>{formatDate(run.created_at)}</time></div>
      <p className="run-title">{agentLabel(run.agent_key)}{run.product_name ? <span> &middot; {run.product_name}</span> : null}</p>
      {reason && <p className="run-reason"><span className="run-reason-label">Reason:</span> {reason}{run.error_code ? <code className="run-code">{run.error_code}</code> : null}</p>}
      {run.asset_ids[0] && <Link to={`/content/${run.asset_ids[0]}`} className="small">Open draft</Link>}
    </div>
  );
}

function ActivityPanel({ data, onAllRuns, onInbox }: { data: CoreData; onAllRuns: () => void; onInbox: () => void }) {
  const { runs, social, steps } = data;
  const notable = runs.data ? pickNotableRun(runs.data.items) : null;
  const newCount = social.data?.engagement_new;
  return (
    <aside className="panel activity" aria-labelledby="activity-h">
      <h2 id="activity-h" className="panel-title"><Activity size={18} aria-hidden="true" /> Activity</h2>
      {runs.isPending ? <Skeleton lines={3} label="Loading latest agent run" /> : runs.isError ? <p className="muted small">Agent activity is unavailable right now.</p> : notable ? <RunCard run={notable} /> : (
        <p className="muted small">No agent has run yet. Generate content or start research and the activity shows up here.</p>
      )}
      <button type="button" className="link-btn" onClick={onAllRuns}>View all runs</button>

      <h3 className="panel-sub">Next steps</h3>
      <ul className="steps" aria-label="Next steps">
        {steps.map((s) => (
          <li key={s.key} className={s.done ? "is-done" : ""}>
            <Link to={s.to}>
              <span className={`step-check${s.done ? " on" : ""}`} aria-hidden="true">{s.done ? <Check size={12} strokeWidth={3} /> : null}</span>
              <span>{s.label}</span>
              <span className="sr-only">{s.done === null ? " (checking)" : s.done ? " (done)" : " (to do)"}</span>
            </Link>
          </li>
        ))}
      </ul>
      <hr className="panel-rule" />
      <button type="button" className="inbox-line" onClick={onInbox}>
        <Mail size={17} aria-hidden="true" />
        <span>{social.isPending ? "Checking inbox" : social.isError ? "Inbox unavailable" : newCount ? `${newCount} new ${newCount === 1 ? "mention" : "mentions"}` : "All caught up."}</span>
      </button>
    </aside>
  );
}

function BrainCard({ data }: { data: CoreData }) {
  const { isAdmin } = useTenancy();
  const { policy } = data;
  return (
    <section className="panel brain" aria-labelledby="brain-h">
      <div className="brain-head">
        <h2 id="brain-h" className="panel-title"><Brain size={18} aria-hidden="true" /> AI brain</h2>
        <span className="info-dot" title="Zero-cost mode only allows AI use that adds no cost. If your allowance or billing is unknown, AURA stops instead of spending." tabIndex={0} role="img" aria-label="About zero-cost mode: AURA only uses AI that adds no cost and stops when billing is unknown."><Info size={16} aria-hidden="true" /></span>
      </div>
      {!isAdmin ? <p className="muted small">AI brain status is visible to admins.</p> : policy.isPending ? <Skeleton lines={2} label="Loading AI status" /> : policy.isError ? <p className="muted small">AI status is unavailable right now.</p> : (
        <>
          <p className="brain-row"><Zap size={15} aria-hidden="true" /> <span>Zero-cost mode</span> <span className={`chip ${policy.data.zero_cost_mode ? "chip-good" : "chip-warn"}`}>{policy.data.zero_cost_mode ? "On" : "Off"}</span></p>
          <p className="brain-spend"><strong>{formatUsd(policy.data.month_spend_usd)}</strong> <span>this month</span></p>
          <p className="muted small brain-cap">{policy.data.monthly_spend_cap_usd ? `Cap ${formatUsd(policy.data.monthly_spend_cap_usd)}` : "No spend cap set."}</p>
        </>
      )}
      <Link to="/settings/connections" className="ghost-btn">Manage</Link>
    </section>
  );
}

function CoreDock({ data, onInbox }: { data: CoreData; onInbox: () => void }) {
  const { social, reviewCount, scheduledCount, nextScheduled } = data;
  const inboxSub = social.isError ? "Unavailable" : social.data ? (social.data.engagement_new ? `${social.data.engagement_new} new` : "All caught up") : "Checking";
  const calSub = scheduledCount === null ? "Checking" : nextScheduled && scheduledCount > 0 ? formatDate(nextScheduled) : "No scheduled posts";
  const apprSub = reviewCount.value === null ? (reviewCount.error ? "Unavailable" : "Checking") : reviewCount.value === 0 ? "No pending approvals" : `${formatCount(reviewCount)} pending`;
  return (
    <nav className="core-dock" aria-label="Shortcuts">
      <button type="button" className="dock-item" onClick={onInbox}><Inbox size={18} aria-hidden="true" /><span><strong>Inbox</strong><small>{inboxSub}</small></span></button>
      <span className="dock-div" aria-hidden="true" />
      <Link className="dock-item" to="/calendar"><CalendarDays size={18} aria-hidden="true" /><span><strong>Calendar</strong><small>{calSub}</small></span></Link>
      <span className="dock-div" aria-hidden="true" />
      <Link className="dock-item" to="/content?status=in_review"><ShieldCheck size={18} aria-hidden="true" /><span><strong>Approvals</strong><small>{apprSub}</small></span></Link>
      <span className="dock-div" aria-hidden="true" />
      <Link className="dock-item" to="/settings/connections"><Brain size={18} aria-hidden="true" /><span><strong>AI Brain</strong></span></Link>
      <span className="dock-div" aria-hidden="true" />
      <Link className="dock-item" to="/settings"><Settings size={18} aria-hidden="true" /><span><strong>Settings</strong></span></Link>
    </nav>
  );
}

/** The AURA Core home: hero, orb with module nodes, command bar, activity panel, AI brain card and shortcut dock. Every figure is real. */
export function CoreDashboard() {
  const scope = useScope();
  const identity = useIdentity();
  const { isAdmin } = useTenancy();
  const navigate = useNavigate();
  const reduced = useReducedMotion();
  const data = useCoreData();
  const [runsOpen, setRunsOpen] = useState(false);
  const [inboxOpen, setInboxOpen] = useState(false);
  const [stopOpen, setStopOpen] = useState(false);
  const firstName = firstNameOf(identity.display_name || identity.email);
  const products = (data.products.data?.items ?? []).map((p) => ({ id: p.id, name: p.name }));

  return (
    <>
    <div className={`core${reduced ? " is-reduced" : ""}`} data-testid="core-dashboard">
      <header className="core-hero rise" style={{ ["--i" as string]: 0 }}>
        <h1 className="core-hello"><span className="sr-only">Command Center. </span>{greetingFor(new Date().getHours())}{firstName ? <>, <span>{firstName}</span></> : null}</h1>
        <p className="core-sub">Your autonomous marketing workspace</p>
      </header>
      <section className="core-stage-wrap" aria-label="AURA Core and modules">
        <CoreStage nodes={buildNodes(data)} />
      </section>
      <div className="core-bottom rise" style={{ ["--i" as string]: 6 }}>
        <BrainCard data={data} />
        <CommandBar onStop={() => (isAdmin ? setStopOpen(true) : navigate("/settings/emergency"))} />
      </div>
      <div className="core-side rise" style={{ ["--i" as string]: 3 }}>
        <ActivityPanel data={data} onAllRuns={() => setRunsOpen(true)} onInbox={() => setInboxOpen(true)} />
      </div>
    </div>
    <CoreDock data={data} onInbox={() => setInboxOpen(true)} />
    <>
      <AgentRunsDialog open={runsOpen} onClose={() => setRunsOpen(false)} />
      <InboxDialog open={inboxOpen} onClose={() => setInboxOpen(false)} products={products} canWrite={canWriteContent(scope.role)} />
      {isAdmin && <ActivateDialog open={stopOpen} tenantId={scope.tenantId} onClose={() => setStopOpen(false)} />}
    </>
    </>
  );
}
