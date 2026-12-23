import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, tenantPath } from "../../api/client";

export type EntitlementUsage = { key: string; unit: string; enabled: boolean; limit: number | null; unlimited: boolean; used: number };
export type Invoice = { id: string; provider_invoice_id: string; status: string; amount_due: number; amount_paid: number; currency: string; hosted_invoice_url: string | null; period_start: string | null; period_end: string | null; created_at: string };
export type TenantBilling = {
  provider: string; plan_code: string | null; plan_name: string | null; status: string | null; current_period_start: string | null; current_period_end: string | null;
  grace_until: string | null; cancel_at_period_end: boolean; has_billing_customer: boolean; entitlements: EntitlementUsage[]; invoices: Invoice[];
};
export type Plan = { code: string; name: string; version: number; prices: { interval: string; currency: string; unit_amount: number | null }[]; entitlements: { key: string; unit: string; description: string; enabled: boolean; limit: number | null; unlimited: boolean }[] };

export function useBilling(tenantId: string, enabled: boolean) {
  return useQuery({
    queryKey: ["billing", tenantId],
    enabled,
    retry: false,
    queryFn: ({ signal }) => api<TenantBilling>("GET", tenantPath(tenantId, "/billing"), { signal }),
  });
}
export function usePlans(enabled: boolean) {
  return useQuery({ queryKey: ["plans"], enabled, staleTime: 5 * 60_000, queryFn: ({ signal }) => api<Plan[]>("GET", "/plans", { signal }) });
}
export function useCheckout(tenantId: string) {
  return useMutation({ mutationFn: (plan_code: string) => api<{ url: string }>("POST", tenantPath(tenantId, "/billing/checkout"), { body: { plan_code } }) });
}
export function usePortal(tenantId: string) {
  return useMutation({ mutationFn: () => api<{ url: string }>("POST", tenantPath(tenantId, "/billing/portal")) });
}

export type SupportGrant = {
  id: string; tenant_id: string; requested_by: string; reason: string; duration_minutes: number; status: string; approved_by: string | null;
  approved_at: string | null; expires_at: string | null; revoked_at: string | null; created_at: string; effective: boolean;
};
export function useSupportGrants(tenantId: string) {
  return useQuery({ queryKey: ["support-access", tenantId], queryFn: ({ signal }) => api<SupportGrant[]>("GET", tenantPath(tenantId, "/support-access"), { signal }) });
}
export function useDecideGrant(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: "approve" | "decline" | "revoke" }) => api<SupportGrant>("POST", tenantPath(tenantId, `/support-access/${encodeURIComponent(id)}/${decision}`)),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["support-access", tenantId] }),
  });
}

/** Only follow https redirects returned by the billing provider. */
export function safeRedirect(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}
export function formatMoney(amountMinor: number, currency: string): string {
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency: currency.toUpperCase() }).format(amountMinor / 100);
  } catch {
    return `${(amountMinor / 100).toFixed(2)} ${currency}`;
  }
}
