import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, apiList, workspacePath } from "../../api/client";
import { ROLE_RANK } from "../settings/accessTokensApi";

type Scope = { tenantId: string; workspaceId: string };
const ws = (s: Scope, rest: string) => workspacePath(s.tenantId, s.workspaceId, rest);

/** Role gates mirror the backend: audit is admin/owner, health is operator and above. */
export const canSeeAudit = (role: string) => (ROLE_RANK[role] ?? -1) >= ROLE_RANK.admin;
export const canSeeHealth = (role: string) => (ROLE_RANK[role] ?? -1) >= ROLE_RANK.operator;
export const isOwner = (role: string) => role === "owner";

// ---------------------------------------------------------------- agent runs
export type RunStatus = "queued" | "running" | "succeeded" | "failed" | "blocked" | "cancelled";
export type AgentRunSummary = {
  id: string;
  agent_key: string;
  status: string;
  error_code: string | null;
  product_id: string;
  product_name: string | null;
  step_count: number;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  asset_ids: string[];
};
export type AgentRunStat = { agent_key: string; runs: number; succeeded: number; failed: number; last_run_at: string; last_status: string };
export type RunFilters = { agent_key?: string; status?: RunStatus | ""; since?: string };

export const RUN_TONE: Record<string, "success" | "danger" | "warning" | "info" | "neutral"> = {
  succeeded: "success", failed: "danger", blocked: "warning", running: "info", queued: "neutral", cancelled: "neutral",
};

export function useRecentRuns(s: Scope, limit = 8) {
  return useQuery({
    queryKey: ["agent-runs", s.tenantId, s.workspaceId, "recent", limit],
    queryFn: ({ signal }) => apiList<AgentRunSummary>(ws(s, "/agent-runs"), { signal, query: { limit } }),
    refetchInterval: 30_000,
  });
}

export function useRunsPaged(s: Scope, filters: RunFilters, enabled = true) {
  return useInfiniteQuery({
    queryKey: ["agent-runs", s.tenantId, s.workspaceId, "paged", filters],
    enabled,
    initialPageParam: "" as string,
    queryFn: ({ signal, pageParam }) => apiList<AgentRunSummary>(ws(s, "/agent-runs"), { signal, query: { limit: 25, cursor: pageParam, agent_key: filters.agent_key, status: filters.status, since: filters.since } }),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
}

export function useRunStats(s: Scope) {
  return useQuery({ queryKey: ["agent-run-stats", s.tenantId, s.workspaceId], queryFn: ({ signal }) => api<AgentRunStat[]>("GET", ws(s, "/agent-run-stats"), { signal }) });
}

export function runDurationSeconds(run: Pick<AgentRunSummary, "started_at" | "finished_at">): number | null {
  if (!run.started_at || !run.finished_at) return null;
  return Math.max(0, Math.round((Date.parse(run.finished_at) - Date.parse(run.started_at)) / 1000));
}

/** Plain-language agent names; unknown keys fall back to the key itself. */
export function agentLabel(key: string): string {
  return key.replace(/[._-]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

// ---------------------------------------------------------------- audit
export type AuditEvent = {
  id: string;
  workspace_id: string;
  actor_user_id: string;
  actor_name: string | null;
  actor_email: string | null;
  action: string;
  resource_type: string;
  resource_id: string;
  via_token_id: string | null;
  via_token_name: string | null;
  created_at: string;
};
export type AuditRetention = { retention_days: number | null; version: number; min_days: number; max_days: number; last_purged_at: string | null; last_purged_count: number | null; idempotent_replay: boolean };
export type AuditFilters = { q?: string; scope?: "workspace" | "tenant"; action?: string; from?: string; to?: string };
export type RetentionInput = { retention_days: number | null; expected_version: number };

export function useAuditEvents(s: Scope, filters: AuditFilters) {
  return useInfiniteQuery({
    queryKey: ["audit-events", s.tenantId, s.workspaceId, filters],
    initialPageParam: "" as string,
    queryFn: ({ signal, pageParam }) => apiList<AuditEvent>(ws(s, "/audit-events"), { signal, query: { limit: 50, cursor: pageParam, ...filters } }),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
}

export function useAuditRetention(s: Scope) {
  return useQuery({ queryKey: ["audit-retention", s.tenantId, s.workspaceId], queryFn: ({ signal }) => api<AuditRetention>("GET", ws(s, "/audit-retention"), { signal }) });
}

export function useSetRetention(s: Scope) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: RetentionInput) => api<AuditRetention>("PUT", ws(s, "/audit-retention"), { body: input }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["audit-retention", s.tenantId, s.workspaceId] });
      void client.invalidateQueries({ queryKey: ["audit-events", s.tenantId, s.workspaceId] });
    },
  });
}

/** Fetch the CSV (session cookie auth) and hand it to the browser as a download. */
export async function downloadAuditCsv(s: Scope, filters: AuditFilters): Promise<void> {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(filters)) if (v) params.set(k, v);
  const qs = params.toString();
  const response = await fetch(`/api/v1${ws(s, "/audit-events/export")}${qs ? `?${qs}` : ""}`, { credentials: "same-origin" });
  if (!response.ok) throw new Error(`export_failed_${response.status}`);
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = "audit-events.csv";
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

const ACTION_LABELS: Record<string, string> = {
  "audit.exported": "Exported the audit log",
  "audit.retention_changed": "Changed audit retention",
  "audit.retention_purged": "Removed expired audit entries",
  "ai_provider.health_checked": "Checked an AI provider",
};
/** Readable text for an action key such as `content.approved`; the raw key stays available as a tooltip. */
export function actionLabel(action: string): string {
  if (ACTION_LABELS[action]) return ACTION_LABELS[action];
  const [area, ...rest] = action.split(".");
  const verb = rest.join(" ").replace(/[_-]+/g, " ");
  return `${verb ? verb.replace(/^\w/, (c) => c.toUpperCase()) : "Action"} (${area.replace(/[_-]+/g, " ")})`;
}

// ---------------------------------------------------------------- health
export type HealthPoint = { checked_at: string; healthy: boolean; latency_ms: number; source: string };
export type HealthProviderEntry = {
  id: string; display_name: string; connector_type: string; enabled: boolean; last_health_status: string | null; last_health_at: string | null;
  checks_24h: number; uptime_24h: number | null; avg_latency_ms_24h: number | null; history: HealthPoint[];
};
export type WorkspaceHealth = {
  generated_at: string;
  status: "ok" | "attention";
  attention: string[];
  stops: { scope: "tenant" | "platform"; capability: string; reason: string; since: string }[];
  dependencies: Record<string, "up" | "down">;
  providers: HealthProviderEntry[];
  channels: { id: string; provider: string; display_name: string; status: string }[];
  jobs: Record<string, number>;
  oldest_queued_seconds: number | null;
  recent_failures: { id: string; type: string; status: string; attempts: number; error_code: string | null; at: string }[];
  agent_runs: { runs_24h: number; failed_24h: number; failure_rate_24h: number | null };
};

export const ATTENTION_LABELS: Record<string, string> = {
  emergency_stop_active: "An emergency stop is active",
  dependency_database_down: "The database is not responding",
  dependency_cache_down: "The cache is not responding",
  ai_provider_unhealthy: "An AI provider is not responding",
  channel_needs_attention: "A publishing channel needs attention",
  failed_jobs: "Background jobs failed in the last day",
  agent_runs_failing: "Most agent runs are failing",
};

export function useWorkspaceHealth(s: Scope, enabled = true, interval = 20_000) {
  return useQuery({
    queryKey: ["workspace-health", s.tenantId, s.workspaceId],
    enabled,
    queryFn: ({ signal }) => api<WorkspaceHealth>("GET", ws(s, "/health"), { signal }),
    refetchInterval: interval,
  });
}

/** "Check now" reuses the existing provider health endpoint, then refreshes the snapshot. */
export function useCheckProvider(s: Scope) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (providerId: string) => api<{ healthy: boolean; latency_ms: number }>("POST", `/tenants/${encodeURIComponent(s.tenantId)}/ai/providers/${encodeURIComponent(providerId)}/health`),
    onSettled: () => void client.invalidateQueries({ queryKey: ["workspace-health", s.tenantId, s.workspaceId] }),
  });
}
