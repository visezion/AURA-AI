import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../api/client";

export type TenantSummary = { tenant_id: string; slug: string; name: string; status: string; plan_code: string | null; subscription_status: string | null; period_end: string | null; workspace_count: number; member_count: number; created_at: string };
export type Page<T> = { items: T[]; total: number; limit: number; offset: number };
export type UserSummary = { user_id: string; email: string; display_name: string; status: string; tenant_count: number; created_at: string };
export type Flag = { key: string; enabled: boolean; source: "database" | "default"; updated_at: string | null };
export type Stop = { id: string; capability: string; reason: string; engaged_at: string };
export type Health = { database: "up" | "down"; valkey: "up" | "down"; queue: { queued: number; running: number; failed: number; oldest_queued_seconds: number }; dead_letters: number; worker_heartbeat_at: string | null };
export type DeadLetter = { job_id: string; tenant_id: string; workspace_id: string; job_type: string; attempts: number; last_error_code: string | null; finished_at: string | null };
export type Announcement = { id: string; title: string; body: string; severity: "info" | "warning" | "critical"; starts_at: string; ends_at: string | null; created_at?: string | null };
export type AuditEntry = { id: string; actor_user_id: string | null; actor_role: string; action: string; target_tenant_id: string | null; resource_type: string; resource_id: string | null; reason: string | null; created_at: string };
export type MutationResult = { applied: boolean; idempotent_replay: boolean };
export const STOP_CAPABILITIES = ["all", "publishing", "ai", "jobs"] as const;

const P = "/admin";
export const adminKeys = { probe: ["admin", "probe"] as const, all: ["admin"] as const };

/** Succeeds only for platform admins on deployments with administration enabled; a 404 or 403 means "hide the console". */
export function useAdminProbe() {
  return useQuery({
    queryKey: adminKeys.probe,
    retry: false,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) => api<Health>("GET", `${P}/system/health`, { signal }),
  });
}

export function useTenants(query: string, status: string, offset: number) {
  return useQuery({ queryKey: ["admin", "tenants", query, status, offset], placeholderData: keepPreviousData, queryFn: ({ signal }) => api<Page<TenantSummary>>("GET", `${P}/tenants`, { signal, query: { query, status, limit: 25, offset } }) });
}
export function useUsers(query: string, offset: number) {
  return useQuery({ queryKey: ["admin", "users", query, offset], placeholderData: keepPreviousData, queryFn: ({ signal }) => api<Page<UserSummary>>("GET", `${P}/users`, { signal, query: { query, limit: 25, offset } }) });
}
export function useFlags() {
  return useQuery({ queryKey: ["admin", "flags"], queryFn: ({ signal }) => api<Flag[]>("GET", `${P}/feature-flags`, { signal }) });
}
export function useStops() {
  return useQuery({ queryKey: ["admin", "stops"], queryFn: ({ signal }) => api<Stop[]>("GET", `${P}/emergency-stop`, { signal }) });
}
export type BusinessSummary = {
  organizations_total: number; organizations_active: number; organizations_suspended: number; organizations_created_in_period: number;
  workspaces_total: number; members_total: number; members_joined_in_period: number;
  subscriptions_trial: number; subscriptions_active: number; subscriptions_grace: number; subscriptions_suspended: number; subscriptions_expired: number; subscriptions_with_provider: number;
  period_from: string; period_to: string; not_tracked: string[];
};
export function useBusinessSummary(days: number) {
  return useQuery({ queryKey: ["admin", "business", days], queryFn: ({ signal }) => api<BusinessSummary>("GET", `${P}/business-summary`, { signal, query: { days } }) });
}
export function useHealth() {
  return useQuery({ queryKey: ["admin", "health"], refetchInterval: 15_000, queryFn: ({ signal }) => api<Health>("GET", `${P}/system/health`, { signal }) });
}
export function useDeadLetters() {
  return useQuery({ queryKey: ["admin", "dead"], queryFn: ({ signal }) => api<DeadLetter[]>("GET", `${P}/jobs/dead-letter`, { signal, query: { limit: 100 } }) });
}
export function useAdminAnnouncements() {
  return useQuery({ queryKey: ["admin", "announcements"], queryFn: ({ signal }) => api<Announcement[]>("GET", `${P}/announcements`, { signal }) });
}
export function useAudit() {
  return useQuery({ queryKey: ["admin", "audit"], queryFn: ({ signal }) => api<AuditEntry[]>("GET", `${P}/audit`, { signal, query: { limit: 200 } }) });
}

export function useAdminMutations() {
  const qc = useQueryClient();
  const done = () => qc.invalidateQueries({ queryKey: adminKeys.all });
  return {
    tenantStatus: useMutation({ mutationFn: ({ id, action, reason }: { id: string; action: "suspend" | "reactivate"; reason: string }) => api<MutationResult>("POST", `${P}/tenants/${encodeURIComponent(id)}/${action}`, { body: { reason } }), onSuccess: done }),
    planOverride: useMutation({ mutationFn: ({ id, plan_code, reason }: { id: string; plan_code: string; reason: string }) => api<MutationResult>("PUT", `${P}/tenants/${encodeURIComponent(id)}/plan`, { body: { plan_code, reason } }), onSuccess: done }),
    flag: useMutation({ mutationFn: ({ key, enabled, reason }: { key: string; enabled: boolean; reason: string }) => api<MutationResult>("PUT", `${P}/feature-flags/${encodeURIComponent(key)}`, { body: { enabled, reason } }), onSuccess: done }),
    stop: useMutation({ mutationFn: ({ capability, reason, release }: { capability: string; reason: string; release: boolean }) => api<MutationResult>("POST", `${P}/emergency-stop${release ? "/release" : ""}`, { body: { capability, reason } }), onSuccess: done }),
    retry: useMutation({ mutationFn: (jobId: string) => api<MutationResult>("POST", `${P}/jobs/${encodeURIComponent(jobId)}/retry`), onSuccess: done }),
    announce: useMutation({
      mutationFn: ({ body, key }: { body: { title: string; body: string; severity: string; starts_at?: string; ends_at?: string }; key: string }) => api<{ id: string }>("POST", `${P}/announcements`, { body, idempotencyKey: key }),
      onSuccess: () => { void done(); void qc.invalidateQueries({ queryKey: ["announcements"] }); },
    }),
  };
}
