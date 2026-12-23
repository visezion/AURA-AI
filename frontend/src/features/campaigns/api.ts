import { useMutation, useQuery, useQueryClient, useInfiniteQuery } from "@tanstack/react-query";
import { api, apiList, workspacePath } from "../../api/client";

type Scope = { tenantId: string; workspaceId: string };
const ws = (s: Scope, rest: string) => workspacePath(s.tenantId, s.workspaceId, rest);

export type CampaignStatus = "draft" | "active" | "paused" | "completed" | "archived";
export type Objective = "awareness" | "traffic" | "signups" | "engagement" | "launch";
export type CampaignChannel = "mastodon" | "bluesky" | "blog" | "email" | "generic";
export type MetricKey = "likes" | "reposts" | "replies";
export type Autonomy = "manual" | "assisted" | "autopilot";
export type SlotStatus = "planned" | "drafted" | "approved" | "scheduled" | "published" | "skipped";

export const OBJECTIVES: Objective[] = ["awareness", "traffic", "signups", "engagement", "launch"];
export const CAMPAIGN_CHANNELS: CampaignChannel[] = ["mastodon", "bluesky", "blog", "email", "generic"];
export const METRICS: MetricKey[] = ["likes", "reposts", "replies"];
export const STATUS_TONE: Record<CampaignStatus, "neutral" | "success" | "warning" | "danger" | "info"> = {
  draft: "neutral", active: "success", paused: "warning", completed: "info", archived: "neutral",
};

export type Strategy = {
  key_messages: string[];
  themes: { name: string; rationale: string }[];
  cadence: Partial<Record<CampaignChannel, number>>;
  data_assessment: { sufficient: boolean; notes: string };
  run_id?: string;
  generated_at?: string;
};
export type Campaign = {
  id: string;
  product_id: string;
  name: string;
  objective: Objective;
  status: CampaignStatus;
  start_date: string;
  end_date: string | null;
  channels: CampaignChannel[];
  cadence: Partial<Record<CampaignChannel, number>>;
  audience_notes: string | null;
  key_messages: string[];
  themes: { name: string; weight: number }[];
  success_metrics: Partial<Record<MetricKey, number>>;
  budget_cents: number;
  strategy: Strategy | null;
  strategy_run_id: string | null;
  version: number;
  paused_reason: string | null;
  consecutive_failures: number;
  qa_fail_count: number;
  cycle_interval_minutes?: number;
  next_cycle_at: string | null;
  last_cycle_at: string | null;
  created_at: string;
  updated_at: string;
};
export type Policy = {
  autonomy_level: Autonomy;
  daily_cap_per_channel: number;
  allowed_channels: CampaignChannel[];
  qa_fail_threshold: number;
  max_consecutive_failures: number;
  lookahead_days: number;
  version: number;
};
export type Slot = {
  id: string;
  campaign_id: string;
  channel: CampaignChannel;
  planned_at: string;
  format: string;
  theme: string | null;
  status: SlotStatus;
  content_asset_id: string | null;
  publication_id: string | null;
  error_code: string | null;
  version: number;
};
export type CampaignDetail = Campaign & { automation: Policy; plan: Slot[] };

type Bucket = { posts: number; posts_with_metrics: number; likes: number; reposts: number; replies: number; engagement: number; mean_engagement: number | null };
export type Performance = {
  campaign_id: string;
  data_sufficient: boolean;
  source: string;
  totals: Bucket;
  by_channel: Record<string, Bucket>;
  by_theme: Record<string, Bucket>;
  targets: Record<string, { target: number; actual: number; ratio: number }>;
};

export type CampaignInput = {
  product_id: string;
  name: string;
  objective: Objective;
  start_date: string;
  end_date: string | null;
  channels: CampaignChannel[];
  cadence: Partial<Record<CampaignChannel, number>>;
  audience_notes: string | null;
  key_messages: string[];
  success_metrics: Partial<Record<MetricKey, number>>;
};

export const campaignKeys = {
  all: (s: Scope) => ["campaigns", s.tenantId, s.workspaceId] as const,
  list: (s: Scope, status: string) => ["campaigns", s.tenantId, s.workspaceId, "list", status] as const,
  detail: (s: Scope, id: string) => ["campaigns", s.tenantId, s.workspaceId, "detail", id] as const,
  perf: (s: Scope, id: string) => ["campaigns", s.tenantId, s.workspaceId, "perf", id] as const,
};

export function useCampaigns(scope: Scope, status: CampaignStatus | "") {
  return useInfiniteQuery({
    queryKey: campaignKeys.list(scope, status),
    initialPageParam: "",
    queryFn: ({ pageParam, signal }) => api<{ items: Campaign[]; next_cursor: string | null }>("GET", ws(scope, "/campaigns"), { signal, query: { status, limit: 50, cursor: pageParam } }),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    select: (data) => ({ items: data.pages.flatMap((page) => page.items) }),
  });
}

export function useCampaign(scope: Scope, id: string) {
  return useQuery({
    queryKey: campaignKeys.detail(scope, id),
    queryFn: ({ signal }) => api<CampaignDetail>("GET", ws(scope, `/campaigns/${encodeURIComponent(id)}`), { signal }),
  });
}

export function usePerformance(scope: Scope, id: string) {
  return useQuery({
    queryKey: campaignKeys.perf(scope, id),
    queryFn: ({ signal }) => api<Performance>("GET", ws(scope, `/campaigns/${encodeURIComponent(id)}/performance`), { signal }),
  });
}

export function useCreateCampaign(scope: Scope) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ body, key }: { body: CampaignInput; key: string }) => api<CampaignDetail>("POST", ws(scope, "/campaigns"), { body, idempotencyKey: key }),
    onSettled: () => qc.invalidateQueries({ queryKey: campaignKeys.all(scope) }),
  });
}

export function useUpdateCampaign(scope: Scope, id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: Partial<Omit<CampaignInput, "product_id">> & { version: number }) => api<CampaignDetail>("PATCH", ws(scope, `/campaigns/${encodeURIComponent(id)}`), { body }),
    onSettled: () => qc.invalidateQueries({ queryKey: campaignKeys.all(scope) }),
  });
}

export function useCampaignTransition(scope: Scope, id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ action, version }: { action: "activate" | "pause" | "archive"; version: number }) =>
      api<CampaignDetail>("POST", ws(scope, `/campaigns/${encodeURIComponent(id)}/${action}`), { body: { version } }),
    onSettled: () => qc.invalidateQueries({ queryKey: campaignKeys.all(scope) }),
  });
}

export function useRequestStrategy(scope: Scope, id: string) {
  return useMutation({
    mutationFn: (key: string) => api<{ run_id: string }>("POST", ws(scope, `/campaigns/${encodeURIComponent(id)}/strategy`), { idempotencyKey: key }),
  });
}

export function useSlotAction(scope: Scope, id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ slot, action, planned_at }: { slot: Slot; action: "skip" | "reschedule"; planned_at?: string }) =>
      api<Slot>("PATCH", ws(scope, `/campaigns/${encodeURIComponent(id)}/plan/${encodeURIComponent(slot.id)}`), { body: { action, version: slot.version, planned_at } }),
    onSettled: () => qc.invalidateQueries({ queryKey: campaignKeys.all(scope) }),
  });
}

export function useSaveAutomation(scope: Scope, id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { autonomy_level: Autonomy; daily_cap_per_channel: number; allowed_channels: CampaignChannel[]; version: number }) =>
      api<Policy>("PUT", ws(scope, `/campaigns/${encodeURIComponent(id)}/automation`), { body }),
    onSettled: () => qc.invalidateQueries({ queryKey: campaignKeys.all(scope) }),
  });
}

/** Campaigns the backend lets people edit (draft, active, paused). */
export const isEditableStatus = (status: CampaignStatus) => status === "draft" || status === "active" || status === "paused";

export type CycleOutcome = "completed" | "skipped" | "failed" | "paused";
export type Cycle = { id: string; campaign_id: string; campaign_name: string; cycle_key: string; outcome: CycleOutcome; summary: Record<string, unknown>; reasoning: unknown[]; created_at: string };

/** Recent autopilot runs of one campaign (newest first). */
export function useCycles(scope: Scope, campaignId: string) {
  return useQuery({
    queryKey: [...campaignKeys.detail(scope, campaignId), "cycles"] as const,
    queryFn: async ({ signal }) => ({ items: (await apiList<Cycle>(ws(scope, "/automation/cycles"), { signal, query: { campaign_id: campaignId, limit: 10 } })).items }),
  });
}
