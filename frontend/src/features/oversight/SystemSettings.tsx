import { HeartPulse } from "lucide-react";
import { Link } from "react-router-dom";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, EmptyState, ErrorState, formatDate, Notice, Skeleton, StatTile } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import { ATTENTION_LABELS, canSeeHealth, useCheckProvider, useWorkspaceHealth, type HealthPoint, type HealthProviderEntry } from "./api";

const JOB_ORDER: [string, string][] = [["queued", "Waiting"], ["running", "Running"], ["succeeded", "Done"], ["failed", "Failed"], ["dead_lettered", "Gave up"], ["cancelled", "Cancelled"]];

export function describeHistory(points: HealthPoint[]): string {
  if (points.length === 0) return "No checks recorded yet.";
  const up = points.filter((p) => p.healthy).length;
  const latencies = points.filter((p) => p.healthy).map((p) => p.latency_ms);
  const avg = latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null;
  return `${up} of ${points.length} recent checks passed${avg !== null ? `, average response ${avg} ms` : ""}. Latest check ${points[points.length - 1].healthy ? "passed" : "failed"}.`;
}

/** Accessible sparkline: bars are response time, red bars are failed checks; the text summary carries the same data. */
export function HealthSparkline({ points, name }: { points: HealthPoint[]; name: string }) {
  const summary = `${name}: ${describeHistory(points)}`;
  if (points.length === 0) return <p className="small muted">{summary}</p>;
  const max = Math.max(1, ...points.map((p) => p.latency_ms));
  const width = 240;
  const height = 36;
  const step = width / points.length;
  return (
    <figure className="sparkline">
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={summary} preserveAspectRatio="none">
        {points.map((p, i) => {
          const h = p.healthy ? Math.max(3, (p.latency_ms / max) * (height - 4)) : height - 2;
          return <rect key={`${p.checked_at}-${i}`} x={i * step + 0.5} y={height - h} width={Math.max(1, step - 1)} height={h} rx="1" fill={p.healthy ? "var(--chart-1)" : "var(--danger)"}><title>{`${formatDate(p.checked_at)}: ${p.healthy ? `${p.latency_ms} ms` : "failed"}`}</title></rect>;
        })}
      </svg>
      <figcaption className="small muted">{summary}</figcaption>
    </figure>
  );
}

function ProviderRow({ provider, canCheck }: { provider: HealthProviderEntry; canCheck: boolean }) {
  const scope = useScope();
  const toast = useToast();
  const check = useCheckProvider(scope);
  const tone = !provider.enabled ? "neutral" : provider.last_health_status === "healthy" ? "success" : provider.last_health_status === "unhealthy" ? "danger" : "neutral";
  const label = !provider.enabled ? "Disabled" : provider.last_health_status === "healthy" ? "Healthy" : provider.last_health_status === "unhealthy" ? "Not responding" : "Not checked yet";
  return (
    <li className="provider-health">
      <div className="provider-health-head">
        <strong>{provider.display_name}</strong> <Badge tone={tone}>{label}</Badge>
        <span className="small muted">
          {provider.uptime_24h !== null ? ` ${Math.round(provider.uptime_24h * 100)}% up in the last 24 hours` : ""}
          {provider.last_health_at ? `, last checked ${formatDate(provider.last_health_at)}` : ""}
        </span>
        {canCheck && (
          <Button
            busy={check.isPending}
            onClick={() => check.mutate(provider.id, { onSuccess: (r) => (r.healthy ? toast.success(`${provider.display_name} responded in ${r.latency_ms} ms.`) : toast.error(`${provider.display_name} did not respond.`)), onError: () => toast.error("The check could not be run.") })}
          >
            Check now
          </Button>
        )}
      </div>
      <HealthSparkline points={provider.history} name={provider.display_name} />
    </li>
  );
}

/** Settings > System: one calm place to see whether everything is running (operators and above). */
export function SystemSettings() {
  const scope = useScope();
  const allowed = canSeeHealth(scope.role);
  const health = useWorkspaceHealth(scope, allowed);
  if (!allowed) return <Notice tone="info">System status is available to operators, admins and owners.</Notice>;
  if (health.isPending) return <Skeleton lines={5} label="Loading system status" />;
  if (health.isError) return <ErrorState error={health.error} onRetry={() => void health.refetch()} title="Could not load system status" />;
  const h = health.data;
  const failing = h.recent_failures;
  return (
    <>
      {h.status === "ok" ? (
        <Notice tone="success"><HeartPulse size={16} aria-hidden="true" /> Everything looks healthy. This page refreshes automatically.</Notice>
      ) : (
        <div className="notice notice-warning" role="alert">
          <strong>Needs attention</strong>
          <ul className="plain">{h.attention.map((a) => <li key={a}>{ATTENTION_LABELS[a] ?? a}</li>)}</ul>
        </div>
      )}
      <div className="stats">
        <StatTile label="Database" value={<Badge tone={h.dependencies.database === "up" ? "success" : "danger"}>{h.dependencies.database === "up" ? "Running" : "Down"}</Badge>} />
        <StatTile label="Cache and queue" value={<Badge tone={h.dependencies.cache === "up" ? "success" : "danger"}>{h.dependencies.cache === "up" ? "Running" : "Down"}</Badge>} />
        <StatTile label="Emergency stop" value={h.stops.length ? <Badge tone="danger">Active</Badge> : <Badge tone="success">Off</Badge>} hint={h.stops.map((s) => `${s.scope === "platform" ? "Platform" : "Organization"}: ${s.capability}`).join(", ") || undefined} />
        <StatTile label="Agent runs (24 hours)" value={h.agent_runs.runs_24h} hint={h.agent_runs.failure_rate_24h === null ? "No runs yet" : `${Math.round(h.agent_runs.failure_rate_24h * 100)}% failed`} />
      </div>
      <Card title="AI providers">
        {h.providers.length === 0 ? <EmptyState title="No AI providers">Connect one in <Link to="/settings/ai">AI providers and policy</Link>.</EmptyState> : (
          <ul className="plain">{h.providers.map((p) => <ProviderRow key={p.id} provider={p} canCheck={scope.role === "admin" || scope.role === "owner"} />)}</ul>
        )}
        <p className="small muted">Providers are checked automatically every 15 minutes. Checks only ask the provider whether it is reachable and never generate text, so they cost nothing.</p>
      </Card>
      <Card title="Background work">
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Background jobs by state</caption>
            <thead><tr>{JOB_ORDER.map(([k, label]) => <th key={k}>{label}</th>)}</tr></thead>
            <tbody><tr>{JOB_ORDER.map(([k]) => <td key={k} className="num">{(h.jobs[k] ?? 0).toLocaleString()}</td>)}</tr></tbody>
          </table>
        </div>
        {h.oldest_queued_seconds !== null && h.oldest_queued_seconds > 300 && <p className="small muted">The oldest waiting job has been queued for {Math.round(h.oldest_queued_seconds / 60)} minutes.</p>}
        {h.channels.length > 0 && (
          <p className="small">Publishing channels: {h.channels.map((c) => <span key={c.id}>{c.display_name} <Badge tone={c.status === "active" ? "success" : "warning"}>{c.status === "active" ? "Connected" : "Needs attention"}</Badge>{" "}</span>)}</p>
        )}
      </Card>
      <Card title="Recent failures">
        {failing.length === 0 ? <p className="muted">No failed background jobs.</p> : (
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Recent failed jobs</caption>
              <thead><tr><th>When</th><th>Job</th><th>Result</th><th>Problem</th></tr></thead>
              <tbody>
                {failing.map((f) => (
                  <tr key={f.id}>
                    <td>{formatDate(f.at)}</td>
                    <td>{f.type}</td>
                    <td><Badge tone="danger">{f.status === "dead_lettered" ? "Gave up" : "Failed"}</Badge> <span className="small muted">after {f.attempts} tries</span></td>
                    <td>{f.error_code ?? "-"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
