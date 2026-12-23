import { useQuery } from "@tanstack/react-query";
import { api, workspacePath } from "../../api/client";

type Scope = { tenantId: string; workspaceId: string };

export type TopCount = { key: string; count: number };
export type ModelMixEntry = { connector_type: string | null; model: string | null; requests: number };
export type ConsumptionMetrics = {
  requests: number; input_tokens: number; output_tokens: number;
  cost_estimate_usd: string | null; cost_certain: boolean | null; requests_without_cost: number; mix: ModelMixEntry[];
};
export type QaMetrics = { evaluated: number; passed: number; warned: number; failed: number; top_reasons: TopCount[] };
export type HumanMetrics = { approved: number; rejected: number; awaiting_decision: number };
export type DownstreamMetrics = { published_assets: number; tracked_clicks: number | null };
export type RateTrend = { previous: number | null; delta: number | null };
export type Trend = { previous_runs: number; runs_delta: number; completion_rate: RateTrend; failure_rate: RateTrend; median_seconds: RateTrend; tokens: RateTrend };
export type Suggestion = { id: string; agent_key: string; rule: string; severity: "attention" | "info"; text: string; evidence: Record<string, unknown> };
export type AgentScorecard = {
  agent_key: string; runs: number; finished: number; succeeded: number; failed: number; blocked: number; cancelled: number; in_progress: number;
  completion_rate: number | null; failure_rate: number | null; blocked_rate: number | null; top_error_codes: TopCount[];
  median_seconds: number | null; p90_seconds: number | null; avg_steps: number | null;
  consumption: ConsumptionMetrics | null; qa: QaMetrics | null; human: HumanMetrics | null; downstream: DownstreamMetrics | null;
  trend: Trend; suggestions: Suggestion[];
};
export type AgentPerformance = { days: number; product_id: string | null; period_start: string; period_end: string; agents: AgentScorecard[] };

export type PerformanceDays = 7 | 30 | 90;

export function useAgentPerformance(s: Scope, days: PerformanceDays) {
  return useQuery({
    queryKey: ["agent-performance", s.tenantId, s.workspaceId, days],
    queryFn: ({ signal }) => api<AgentPerformance>("GET", workspacePath(s.tenantId, s.workspaceId, "/agent-performance"), { signal, query: { days } }),
  });
}

export const NOT_RECORDED = "Not recorded";

export function formatPercent(value: number | null): string {
  return value === null ? NOT_RECORDED : `${Math.round(value * 100)}%`;
}

export function formatSeconds(value: number | null): string {
  if (value === null) return NOT_RECORDED;
  if (value < 60) return `${Math.round(value)}s`;
  return `${Math.floor(value / 60)}m ${Math.round(value % 60)}s`;
}

/** "+5 pts" / "-12 pts" / "No previous data"; rates only (a delta of 0.05 is five points). */
export function formatRateDelta(delta: number | null): string {
  if (delta === null) return "No previous data";
  const points = Math.round(delta * 100);
  return points === 0 ? "No change" : `${points > 0 ? "+" : "-"}${Math.abs(points)} pts`;
}

export function formatCost(c: ConsumptionMetrics): string {
  if (c.cost_estimate_usd === null) return NOT_RECORDED;
  const amount = `$${Number(c.cost_estimate_usd).toFixed(4)}`;
  return c.cost_certain ? amount : `${amount} (estimate)`;
}
