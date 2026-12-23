import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../api/client";

export type FeedbackType = "feedback" | "bug" | "feature_request";
export type FeedbackSeverity = "low" | "medium" | "high" | "critical";
export type FeedbackStatus = "new" | "triaged" | "resolved";
export const FEEDBACK_TYPES: { value: FeedbackType; label: string }[] = [
  { value: "feedback", label: "General feedback" },
  { value: "bug", label: "Report a problem" },
  { value: "feature_request", label: "Request a feature" },
];
export type FeedbackInput = { type: FeedbackType; message: string; page_url?: string | null; severity?: FeedbackSeverity | null };
export type Feedback = {
  id: string; type: FeedbackType; severity: FeedbackSeverity | null; message: string; page_url: string | null; status: FeedbackStatus;
  submitted_by_user_id: string | null; status_changed_at: string | null; created_at: string;
};
export type FeedbackMeta = {
  id: string; tenant_id: string; tenant_name: string; kind: FeedbackType; severity: FeedbackSeverity | null; status: FeedbackStatus;
  message_length: number; created_at: string; status_changed_at: string | null;
};
export type FeedbackMetaPage = { items: FeedbackMeta[]; total: number; limit: number; offset: number };
export type FeedbackStatusResult = { applied: boolean; idempotent_replay: boolean };

const keys = { list: (tenantId: string) => ["feedback", tenantId] as const, admin: ["admin", "feedback"] as const };

export function useSubmitFeedback(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ body, key }: { body: FeedbackInput; key: string }) => api<Feedback>("POST", `/tenants/${encodeURIComponent(tenantId)}/feedback`, { body, idempotencyKey: key }),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.list(tenantId) }),
  });
}

export function useFeedbackList(tenantId: string, status: string) {
  return useQuery({
    queryKey: [...keys.list(tenantId), status],
    queryFn: ({ signal }) => api<Feedback[]>("GET", `/tenants/${encodeURIComponent(tenantId)}/feedback`, { signal, query: { status: status || undefined, limit: 100 } }),
  });
}

export function useFeedbackStatus(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, status }: { id: string; status: "triaged" | "resolved" }) => api<Feedback>("POST", `/tenants/${encodeURIComponent(tenantId)}/feedback/${encodeURIComponent(id)}/status`, { body: { status } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.list(tenantId) }),
  });
}

export function useAdminFeedback(status: string, offset: number) {
  return useQuery({
    queryKey: [...keys.admin, status, offset],
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) => api<FeedbackMetaPage>("GET", "/admin/feedback", { signal, query: { status: status || undefined, limit: 25, offset } }),
  });
}

export function useAdminFeedbackStatus() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, status, reason }: { id: string; status: "triaged" | "resolved"; reason: string }) => api<FeedbackStatusResult>("POST", `/admin/feedback/${encodeURIComponent(id)}/status`, { body: { status, reason } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.admin }),
  });
}
