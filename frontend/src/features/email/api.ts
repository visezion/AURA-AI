import { useMutation, useQuery, useQueryClient, useInfiniteQuery } from "@tanstack/react-query";
import { api, workspacePath } from "../../api/client";

type Scope = { tenantId: string; workspaceId: string };
const ws = (s: Scope, rest: string) => workspacePath(s.tenantId, s.workspaceId, rest);

export type Purpose = "newsletter" | "product_updates";
export type SmtpSecurity = "starttls" | "ssl" | "none";

export type EmailSettings = {
  configured: boolean;
  sender_name?: string;
  sender_email?: string;
  reply_to?: string | null;
  postal_address?: string;
  smtp?: { host: string; port: number; security: SmtpSecurity; username: string | null; password_configured: boolean };
  tracking_enabled: boolean;
  webhook_configured: boolean;
  version?: number;
};
export type EmailSettingsInput = {
  sender_name: string; sender_email: string; reply_to: string | null; postal_address: string; tracking_enabled: boolean;
  smtp: { host: string; port: number; security: SmtpSecurity; username: string | null; password?: string };
};
export type WebhookSecret = { webhook_path: string; signing_secret: string; signature_header: string };

export type EmailList = { id: string; name: string; description: string | null; purpose: Purpose; created_at: string; member_count: number };
export type SignupForm = {
  id: string; name: string; token_prefix: string; list_id: string; product_id: string | null; purpose: Purpose; consent_texts: Record<string, string>;
  current_consent_version: string; allowed_origins: string[]; status: "active" | "disabled"; created_at: string; subscribe_path: string | null; token?: string;
};
export type EmailImport = { id: string; list_id: string; require_double_opt_in: boolean; total: number; imported: number; duplicates: number; invalid: number; suppressed: number; created_at: string };
export type EmailCampaignStatus = "draft" | "scheduled" | "sending" | "sent" | "cancelled" | "failed";
export type EmailCampaign = {
  id: string; name: string; subject: string; preheader: string | null; body_text?: string; content_asset_id: string | null; list_id: string; status: EmailCampaignStatus;
  scheduled_at: string | null; started_at: string | null; finished_at: string | null; last_error_code: string | null; version: number; created_at: string; updated_at: string;
};
export type CampaignStats = { status: string; recipients: number; messages: Record<string, number>; skipped_reasons: Record<string, number>; events: Record<string, number> };

export const emailKeys = {
  all: (s: Scope) => ["email", s.tenantId, s.workspaceId] as const,
  settings: (s: Scope) => ["email", s.tenantId, s.workspaceId, "settings"] as const,
  lists: (s: Scope) => ["email", s.tenantId, s.workspaceId, "lists"] as const,
  forms: (s: Scope) => ["email", s.tenantId, s.workspaceId, "forms"] as const,
  imports: (s: Scope) => ["email", s.tenantId, s.workspaceId, "imports"] as const,
  campaigns: (s: Scope, status: string) => ["email", s.tenantId, s.workspaceId, "campaigns", status] as const,
  stats: (s: Scope, id: string) => ["email", s.tenantId, s.workspaceId, "stats", id] as const,
};

export function useEmailSettings(scope: Scope, enabled = true) {
  return useQuery({ queryKey: emailKeys.settings(scope), enabled, queryFn: ({ signal }) => api<EmailSettings>("GET", ws(scope, "/email/settings"), { signal }) });
}
export function useSaveEmailSettings(scope: Scope) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: EmailSettingsInput) => api<EmailSettings>("PUT", ws(scope, "/email/settings"), { body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: emailKeys.all(scope) }),
  });
}
export function useTestSend(scope: Scope) {
  return useMutation({ mutationFn: (to_email: string) => api<{ status: string }>("POST", ws(scope, "/email/settings/test"), { body: { to_email } }) });
}
export function useRotateWebhook(scope: Scope) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<WebhookSecret>("POST", ws(scope, "/email/settings/webhook")),
    onSuccess: () => qc.invalidateQueries({ queryKey: emailKeys.settings(scope) }),
  });
}

export function useLists(scope: Scope) {
  return useQuery({ queryKey: emailKeys.lists(scope), queryFn: ({ signal }) => api<EmailList[]>("GET", ws(scope, "/email/lists"), { signal }) });
}
export function useListMutations(scope: Scope) {
  const qc = useQueryClient();
  const done = () => qc.invalidateQueries({ queryKey: emailKeys.lists(scope) });
  return {
    create: useMutation({ mutationFn: ({ body, key }: { body: { name: string; description?: string; purpose: Purpose }; key: string }) => api<EmailList>("POST", ws(scope, "/email/lists"), { body, idempotencyKey: key }), onSuccess: done }),
    update: useMutation({ mutationFn: ({ id, body }: { id: string; body: { name?: string; description?: string | null } }) => api<EmailList>("PATCH", ws(scope, `/email/lists/${encodeURIComponent(id)}`), { body }), onSuccess: done }),
    remove: useMutation({ mutationFn: (id: string) => api<void>("DELETE", ws(scope, `/email/lists/${encodeURIComponent(id)}`)), onSuccess: done }),
  };
}

export function useForms(scope: Scope) {
  return useQuery({ queryKey: emailKeys.forms(scope), queryFn: ({ signal }) => api<SignupForm[]>("GET", ws(scope, "/email/forms"), { signal }) });
}
export type FormInput = { name: string; list_id: string; product_id?: string; purpose: Purpose; consent_texts: Record<string, string>; current_consent_version: string; allowed_origins: string[] };
export function useFormMutations(scope: Scope) {
  const qc = useQueryClient();
  const done = () => qc.invalidateQueries({ queryKey: emailKeys.forms(scope) });
  return {
    create: useMutation({ mutationFn: ({ body, key }: { body: FormInput; key: string }) => api<SignupForm>("POST", ws(scope, "/email/forms"), { body, idempotencyKey: key }), onSuccess: done }),
    update: useMutation({
      mutationFn: ({ id, body }: { id: string; body: { name?: string; consent_texts?: Record<string, string>; current_consent_version?: string; allowed_origins?: string[]; status?: "active" | "disabled" } }) =>
        api<SignupForm>("PATCH", ws(scope, `/email/forms/${encodeURIComponent(id)}`), { body }),
      onSuccess: done,
    }),
    rotate: useMutation({ mutationFn: (id: string) => api<SignupForm>("POST", ws(scope, `/email/forms/${encodeURIComponent(id)}/rotate-token`)), onSuccess: done }),
  };
}

export function useImports(scope: Scope) {
  return useQuery({ queryKey: emailKeys.imports(scope), queryFn: ({ signal }) => api<EmailImport[]>("GET", ws(scope, "/email/imports"), { signal }) });
}
export function useCreateImport(scope: Scope) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ body, key }: { body: { list_id: string; purpose: Purpose; csv_text: string; attested: boolean; attestation_text: string; require_double_opt_in: boolean }; key: string }) =>
      api<EmailImport>("POST", ws(scope, "/email/imports"), { body, idempotencyKey: key }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: emailKeys.imports(scope) }); void qc.invalidateQueries({ queryKey: emailKeys.lists(scope) }); void qc.invalidateQueries({ queryKey: ["contacts", scope.tenantId, scope.workspaceId] }); },
  });
}

export function useEmailCampaigns(scope: Scope, status: string) {
  return useInfiniteQuery({
    queryKey: emailKeys.campaigns(scope, status),
    initialPageParam: "",
    queryFn: ({ pageParam, signal }) => api<{ items: EmailCampaign[]; next_cursor: string | null }>("GET", ws(scope, "/email/campaigns"), { signal, query: { status, limit: 50, cursor: pageParam } }),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    select: (data) => ({ items: data.pages.flatMap((page) => page.items) }),
  });
}
export function useEmailCampaignStats(scope: Scope, id: string, enabled: boolean) {
  return useQuery({ queryKey: emailKeys.stats(scope, id), enabled, queryFn: ({ signal }) => api<CampaignStats>("GET", ws(scope, `/email/campaigns/${encodeURIComponent(id)}/stats`), { signal }) });
}
export function useEmailCampaignMutations(scope: Scope) {
  const qc = useQueryClient();
  const done = () => qc.invalidateQueries({ queryKey: emailKeys.all(scope) });
  return {
    create: useMutation({ mutationFn: ({ body, key }: { body: { name: string; subject: string; preheader?: string; list_id: string; body_text?: string; content_asset_id?: string }; key: string }) => api<EmailCampaign>("POST", ws(scope, "/email/campaigns"), { body, idempotencyKey: key }), onSuccess: done }),
    schedule: useMutation({ mutationFn: ({ c, scheduled_at }: { c: EmailCampaign; scheduled_at: string | null }) => api<EmailCampaign>("POST", ws(scope, `/email/campaigns/${encodeURIComponent(c.id)}/schedule`), { body: { version: c.version, scheduled_at } }), onSuccess: done, onError: done }),
    cancel: useMutation({ mutationFn: (id: string) => api<EmailCampaign>("POST", ws(scope, `/email/campaigns/${encodeURIComponent(id)}/cancel`)), onSuccess: done }),
    remove: useMutation({ mutationFn: (id: string) => api<void>("DELETE", ws(scope, `/email/campaigns/${encodeURIComponent(id)}`)), onSuccess: done }),
  };
}
