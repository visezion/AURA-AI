import { useMutation, useQuery, useQueryClient, useInfiniteQuery } from "@tanstack/react-query";
import { api, workspacePath } from "../../api/client";

type Scope = { tenantId: string; workspaceId: string };
const ws = (s: Scope, rest: string) => workspacePath(s.tenantId, s.workspaceId, rest);

export type Stage = "new" | "qualified" | "contacted" | "won" | "lost";
export const STAGES: Stage[] = ["new", "qualified", "contacted", "won", "lost"];
export const STAGE_LABEL: Record<Stage, string> = { new: "New", qualified: "Qualified", contacted: "Contacted", won: "Won", lost: "Lost" };

export type Contact = { id: string; email: string; name: string | null; source: string; status: "active" | "suppressed"; created_at: string; newsletter_consent: string | null; product_updates_consent: string | null };
export type ContactPage = { items: Contact[]; total: number; limit: number; offset: number };
export type ConsentEntry = { purpose: string; method: string; status: string; created_at: string };
export type ContactDetail = Omit<Contact, "newsletter_consent" | "product_updates_consent"> & { consents: ConsentEntry[]; lists: { id: string; name: string }[] };
export type Lead = {
  id: string; contact_id: string; email: string; contact_name: string | null; product_id: string | null; stage: Stage; score: number;
  score_explanation: { rule: string; points: number }[] | null; notes: string | null; owner_user_id: string | null; version: number; created_at: string; updated_at: string;
};

export const leadKeys = {
  contacts: (s: Scope) => ["contacts", s.tenantId, s.workspaceId] as const,
  contactList: (s: Scope, q: string, status: string, offset: number) => ["contacts", s.tenantId, s.workspaceId, "list", q, status, offset] as const,
  contact: (s: Scope, id: string) => ["contacts", s.tenantId, s.workspaceId, "detail", id] as const,
  leads: (s: Scope) => ["leads", s.tenantId, s.workspaceId] as const,
};
export const CONTACT_PAGE = 25;

export function useContacts(scope: Scope, q: string, status: string, offset: number) {
  return useQuery({
    queryKey: leadKeys.contactList(scope, q, status, offset),
    queryFn: ({ signal }) => api<ContactPage>("GET", ws(scope, "/contacts"), { signal, query: { q, status, limit: CONTACT_PAGE, offset } }),
    placeholderData: (previous) => previous,
  });
}

export function useContact(scope: Scope, id: string) {
  return useQuery({ queryKey: leadKeys.contact(scope, id), queryFn: ({ signal }) => api<ContactDetail>("GET", ws(scope, `/contacts/${encodeURIComponent(id)}`), { signal }) });
}

export function exportContact(scope: Scope, id: string) {
  return api<Record<string, unknown>>("GET", ws(scope, `/contacts/${encodeURIComponent(id)}/export`));
}

export function useEraseContact(scope: Scope, id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<{ erased: boolean; suppression_retained: boolean }>("POST", ws(scope, `/contacts/${encodeURIComponent(id)}/erase`)),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: leadKeys.contacts(scope) }); void qc.invalidateQueries({ queryKey: leadKeys.leads(scope) }); },
  });
}

export function useLeads(scope: Scope) {
  return useInfiniteQuery({
    queryKey: leadKeys.leads(scope),
    initialPageParam: "",
    queryFn: ({ pageParam, signal }) => api<{ items: Lead[]; next_cursor: string | null }>("GET", ws(scope, "/leads"), { signal, query: { limit: 100, cursor: pageParam } }),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    select: (data) => ({ items: data.pages.flatMap((page) => page.items) }),
  });
}

export function useCreateLead(scope: Scope) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ body, key }: { body: { contact_id: string; product_id?: string; notes?: string }; key: string }) => api<Lead>("POST", ws(scope, "/leads"), { body, idempotencyKey: key }),
    onSuccess: () => qc.invalidateQueries({ queryKey: leadKeys.leads(scope) }),
  });
}

export function useChangeStage(scope: Scope) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ lead, stage }: { lead: Lead; stage: Stage }) => api<Lead>("POST", ws(scope, `/leads/${encodeURIComponent(lead.id)}/stage`), { body: { version: lead.version, stage } }),
    onSettled: () => qc.invalidateQueries({ queryKey: leadKeys.leads(scope) }),
  });
}

export function useDeleteLead(scope: Scope) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<void>("DELETE", ws(scope, `/leads/${encodeURIComponent(id)}`)),
    onSuccess: () => qc.invalidateQueries({ queryKey: leadKeys.leads(scope) }),
  });
}
