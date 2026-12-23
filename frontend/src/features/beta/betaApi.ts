import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../api/client";

export type BetaConsent = { version: string; text: string; confirmation_email: boolean };
export type BetaApplication = { name: string; email: string; company: string; website: string; interest: string; consent: boolean; consent_text_version: string; hp?: string };
export type BetaAccepted = { status: "received"; confirmation_email: boolean };
export type BetaStatus = "unconfirmed" | "confirmed" | "approved" | "declined";
export type BetaRequest = {
  id: string; name: string; email: string; company: string; website: string; interest: string; consent_text_version: string; consent_at: string;
  status: BetaStatus; confirmed_at: string | null; confirmation_sent_at: string | null; reviewed_by: string | null; reviewed_at: string | null; review_note: string | null; created_at: string;
};
export type BetaRequestPage = { items: BetaRequest[]; total: number; limit: number; offset: number };
export type BetaReviewResult = { applied: boolean; idempotent_replay: boolean };

export const betaKeys = { consent: ["beta", "consent"] as const, admin: ["admin", "beta"] as const };

export function useBetaConsent() {
  return useQuery({ queryKey: betaKeys.consent, staleTime: 5 * 60_000, queryFn: ({ signal }) => api<BetaConsent>("GET", "/public/beta/consent", { signal }) });
}

export function submitBetaApplication(body: BetaApplication, idempotencyKey?: string) {
  return api<BetaAccepted>("POST", "/public/beta", { body, idempotencyKey });
}

export function useBetaRequests(status: string, offset: number) {
  return useQuery({
    queryKey: [...betaKeys.admin, status, offset],
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) => api<BetaRequestPage>("GET", "/admin/beta-requests", { signal, query: { status: status || undefined, limit: 25, offset } }),
  });
}

export function useBetaMutations() {
  const qc = useQueryClient();
  const done = () => qc.invalidateQueries({ queryKey: betaKeys.admin });
  return {
    review: useMutation({ mutationFn: ({ id, decision, note }: { id: string; decision: "approved" | "declined"; note: string }) => api<BetaReviewResult>("POST", `/admin/beta-requests/${encodeURIComponent(id)}/review`, { body: { decision, note } }), onSuccess: done }),
    erase: useMutation({ mutationFn: ({ id, reason }: { id: string; reason: string }) => api<BetaReviewResult>("POST", `/admin/beta-requests/${encodeURIComponent(id)}/erase`, { body: { reason } }), onSuccess: done }),
  };
}
