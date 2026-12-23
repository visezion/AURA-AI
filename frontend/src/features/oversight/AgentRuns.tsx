import { useState } from "react";
import { Link } from "react-router-dom";
import { Dialog } from "../../components/Dialog";
import { Badge, Button, EmptyState, ErrorState, formatDate, Skeleton, SelectField } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import { agentLabel, RUN_TONE, runDurationSeconds, useRecentRuns, useRunsPaged, useRunStats, type AgentRunSummary, type RunStatus } from "./api";

function Duration({ run }: { run: AgentRunSummary }) {
  const seconds = runDurationSeconds(run);
  if (seconds === null) return <span className="muted">{run.status === "running" ? "In progress" : "-"}</span>;
  return <>{seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`}</>;
}

function Assets({ run }: { run: AgentRunSummary }) {
  if (run.asset_ids.length === 0) return <span className="muted">No content produced</span>;
  return (
    <>
      {run.asset_ids.map((id, i) => <Link key={id} to={`/content/${id}`} className="small">{run.asset_ids.length > 1 ? `Open draft ${i + 1}` : "Open draft"}</Link>)}
    </>
  );
}

/** Compact activity feed for the Command Center: the latest runs with a link to what they produced. */
export function RecentRunsCard() {
  const scope = useScope();
  const runs = useRecentRuns(scope);
  const [open, setOpen] = useState(false);
  if (runs.isPending) return <Skeleton lines={3} label="Loading recent agent runs" />;
  if (runs.isError) return <ErrorState error={runs.error} onRetry={() => void runs.refetch()} title="Could not load agent runs" />;
  const items = runs.data.items;
  return (
    <>
      {items.length === 0 ? (
        <p className="muted">No agent has run yet. Generate content or start research and the activity shows up here.</p>
      ) : (
        <ul className="plain run-feed" aria-label="Latest agent runs">
          {items.map((run) => (
            <li key={run.id}>
              <Badge tone={RUN_TONE[run.status] ?? "neutral"}>{run.status}</Badge>
              <span><strong>{agentLabel(run.agent_key)}</strong>{run.product_name ? <span className="muted"> for {run.product_name}</span> : null}</span>
              <time className="small muted" dateTime={run.created_at}>{formatDate(run.created_at)}</time>
              {run.asset_ids[0] ? <Link to={`/content/${run.asset_ids[0]}`} className="small">Open draft</Link> : run.error_code ? <span className="small muted">{run.error_code}</span> : <span />}
            </li>
          ))}
        </ul>
      )}
      <div className="quick-links">
        <Button onClick={() => setOpen(true)}>View all runs</Button>
      </div>
      <AgentRunsDialog open={open} onClose={() => setOpen(false)} />
    </>
  );
}

const STATUSES: RunStatus[] = ["queued", "running", "succeeded", "failed", "blocked", "cancelled"];

export function AgentRunsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const scope = useScope();
  const [agent, setAgent] = useState("");
  const [status, setStatus] = useState<RunStatus | "">("");
  const [selected, setSelected] = useState<string | null>(null);
  const stats = useRunStats(scope);
  const runs = useRunsPaged(scope, { agent_key: agent || undefined, status }, open);
  const rows = runs.data?.pages.flatMap((p) => p.items) ?? [];
  const current = stats.data?.find((s) => s.agent_key === agent);
  return (
    <Dialog open={open} title="Agent runs" onClose={onClose}>
      <div className="filters">
        <SelectField label="Agent" value={agent} onChange={(e) => setAgent(e.target.value)}>
          <option value="">All agents</option>
          {(stats.data ?? []).map((s) => <option key={s.agent_key} value={s.agent_key}>{agentLabel(s.agent_key)}</option>)}
        </SelectField>
        <SelectField label="Status" value={status} onChange={(e) => setStatus(e.target.value as RunStatus | "")}>
          <option value="">Any status</option>
          {STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
        </SelectField>
      </div>
      {current && <p className="muted small">Last 30 days: {current.succeeded} of {current.runs} runs succeeded{current.failed ? `, ${current.failed} failed` : ""}.</p>}
      {runs.isPending ? <Skeleton lines={4} label="Loading agent runs" /> : runs.isError ? <ErrorState error={runs.error} onRetry={() => void runs.refetch()} title="Could not load agent runs" /> : rows.length === 0 ? (
        <EmptyState title="No runs match">Try a different agent or status.</EmptyState>
      ) : (
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Agent runs, newest first</caption>
            <thead><tr><th>Agent</th><th>Status</th><th>Started</th><th>Took</th><th><span className="sr-only">Details</span></th></tr></thead>
            <tbody>
              {rows.map((run) => (
                <RunRow key={run.id} run={run} expanded={selected === run.id} onToggle={() => setSelected(selected === run.id ? null : run.id)} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {runs.hasNextPage && <div className="row-actions"><Button busy={runs.isFetchingNextPage} onClick={() => void runs.fetchNextPage()}>Load more</Button></div>}
    </Dialog>
  );
}

function RunRow({ run, expanded, onToggle }: { run: AgentRunSummary; expanded: boolean; onToggle: () => void }) {
  return (
    <>
      <tr>
        <td><strong>{agentLabel(run.agent_key)}</strong>{run.product_name && <div className="small muted">{run.product_name}</div>}</td>
        <td><Badge tone={RUN_TONE[run.status] ?? "neutral"}>{run.status}</Badge></td>
        <td>{formatDate(run.started_at ?? run.created_at)}</td>
        <td><Duration run={run} /></td>
        <td><Button aria-expanded={expanded} onClick={onToggle}>{expanded ? "Hide" : "Details"}</Button></td>
      </tr>
      {expanded && (
        <tr>
          <td colSpan={5}>
            <dl className="kv">
              <div><dt>Created</dt><dd>{formatDate(run.created_at)}</dd></div>
              <div><dt>Finished</dt><dd>{run.finished_at ? formatDate(run.finished_at) : "Not finished"}</dd></div>
              <div><dt>Steps</dt><dd>{run.step_count}</dd></div>
              {run.error_code && <div><dt>Problem</dt><dd>{run.error_code}</dd></div>}
              <div><dt>Produced</dt><dd><Assets run={run} /></dd></div>
            </dl>
          </td>
        </tr>
      )}
    </>
  );
}
