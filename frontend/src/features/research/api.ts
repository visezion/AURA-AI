import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, workspacePath } from "../../api/client";

type Scope = { tenantId: string; workspaceId: string };
const base = (s: Scope, productId: string, rest: string) => workspacePath(s.tenantId, s.workspaceId, `/products/${encodeURIComponent(productId)}${rest}`);

export type ResearchKind = "market" | "audience" | "competitor" | "seo";
export type Competitor = { id: string; name: string; website: string; notes: string | null; source: string; status: "active" | "suggested" | "archived"; created_at: string; updated_at: string };
export type ResearchRun = { id: string; kind: ResearchKind; status: string; focus: string | null; agent_run_id: string; error_code: string | null; findings_count: number; created_at: string; started_at: string | null; finished_at: string | null };
export type FindingSource = { url: string; title: string | null; retrieved_at: string; quote: string | null };
export type Finding = { id: string; run_id: string; kind: ResearchKind; title: string; summary: string; details: Record<string, unknown>; confidence: string; inferred_from_product_knowledge: boolean; created_at: string; sources: FindingSource[] };
export type Keyword = { id: string; run_id: string; keyword: string; intent: string; rationale: string; source_urls: string[]; search_volume: number | null; created_at: string };

export const isRunActive = (status: string) => status === "queued" || status === "running";

export const researchKeys = {
  all: (s: Scope, p: string) => ["research", s.tenantId, s.workspaceId, p] as const,
  competitors: (s: Scope, p: string, status: string) => ["research", s.tenantId, s.workspaceId, p, "competitors", status] as const,
  runs: (s: Scope, p: string, kind: string) => ["research", s.tenantId, s.workspaceId, p, "runs", kind] as const,
  findings: (s: Scope, p: string, kind: string) => ["research", s.tenantId, s.workspaceId, p, "findings", kind] as const,
  keywords: (s: Scope, p: string, intent: string) => ["research", s.tenantId, s.workspaceId, p, "keywords", intent] as const,
};

export function useCompetitors(scope: Scope, productId: string, status: string) {
  return useQuery({
    queryKey: researchKeys.competitors(scope, productId, status),
    queryFn: ({ signal }) => api<Competitor[]>("GET", base(scope, productId, "/competitors"), { signal, query: { status } }),
  });
}

export function useCompetitorMutations(scope: Scope, productId: string) {
  const qc = useQueryClient();
  const done = () => qc.invalidateQueries({ queryKey: researchKeys.all(scope, productId) });
  return {
    create: useMutation({
      mutationFn: ({ body, key }: { body: { name: string; website: string; notes?: string }; key: string }) => api<Competitor>("POST", base(scope, productId, "/competitors"), { body, idempotencyKey: key }),
      onSuccess: done,
    }),
    update: useMutation({
      mutationFn: ({ id, body }: { id: string; body: { name?: string; website?: string; notes?: string | null; status?: "active" | "archived" } }) => api<Competitor>("PATCH", base(scope, productId, `/competitors/${encodeURIComponent(id)}`), { body }),
      onSuccess: done,
    }),
    remove: useMutation({
      mutationFn: (id: string) => api<void>("DELETE", base(scope, productId, `/competitors/${encodeURIComponent(id)}`)),
      onSuccess: done,
    }),
  };
}

/** Lists runs of a kind; refetches every 3s while any run is queued or running. */
export function useRuns(scope: Scope, productId: string, kind: ResearchKind) {
  return useQuery({
    queryKey: researchKeys.runs(scope, productId, kind),
    queryFn: ({ signal }) => api<ResearchRun[]>("GET", base(scope, productId, "/research/runs"), { signal, query: { kind, limit: 10 } }),
    refetchInterval: (query) => (query.state.data?.some((r) => isRunActive(r.status)) ? 3000 : false),
    staleTime: 0,
  });
}

export function useStartRun(scope: Scope, productId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ body, key }: { body: { kind: ResearchKind; focus?: string }; key: string }) => api<{ run_id: string }>("POST", base(scope, productId, "/research/runs"), { body, idempotencyKey: key }),
    onSuccess: () => qc.invalidateQueries({ queryKey: researchKeys.all(scope, productId) }),
  });
}

export function useFindings(scope: Scope, productId: string, kind: ResearchKind) {
  return useQuery({
    queryKey: researchKeys.findings(scope, productId, kind),
    queryFn: ({ signal }) => api<Finding[]>("GET", base(scope, productId, "/research/findings"), { signal, query: { kind, limit: 100 } }),
  });
}

export function useDeleteFinding(scope: Scope, productId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<void>("DELETE", base(scope, productId, `/research/findings/${encodeURIComponent(id)}`)),
    onSuccess: () => qc.invalidateQueries({ queryKey: researchKeys.all(scope, productId) }),
  });
}

export function useKeywords(scope: Scope, productId: string, intent: string) {
  return useQuery({
    queryKey: researchKeys.keywords(scope, productId, intent),
    queryFn: ({ signal }) => api<Keyword[]>("GET", base(scope, productId, "/research/keywords"), { signal, query: { intent, limit: 100 } }),
  });
}
