import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, apiList, workspacePath } from "../../api/client";
import type { KnowledgeHit, KnowledgeSource, SourceKind } from "../../api/types";

type Scope = { tenantId: string; workspaceId: string };

export const knowledgeKeys = {
  sources: (s: Scope, productId: string) => ["knowledge", s.tenantId, s.workspaceId, productId, "sources"] as const,
};
const base = (s: Scope, productId: string) => workspacePath(s.tenantId, s.workspaceId, `/products/${encodeURIComponent(productId)}/knowledge`);

/** Sources are in flight while queued or ingesting. */
export function hasActiveSources(sources: KnowledgeSource[] | undefined): boolean {
  return !!sources?.some((x) => x.status === "queued" || x.status === "ingesting");
}

export function useSources(scope: Scope, productId: string) {
  return useInfiniteQuery({
    queryKey: knowledgeKeys.sources(scope, productId),
    initialPageParam: "",
    queryFn: ({ pageParam, signal }) => apiList<KnowledgeSource>(`${base(scope, productId)}/sources`, { signal, query: { limit: 50, cursor: pageParam } }),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    select: (data) => data.pages.flatMap((page) => page.items),
    refetchInterval: (query) => (hasActiveSources(query.state.data?.pages.flatMap((page) => page.items)) ? 3000 : false),
  });
}

export type NewSource = { kind: SourceKind; uri?: string; title?: string; text?: string; crawl?: { max_pages?: number } };

export function useAddSource(scope: Scope, productId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ body, key }: { body: NewSource; key: string }) => api<{ id: string; status: string }>("POST", `${base(scope, productId)}/sources`, { body, idempotencyKey: key }),
    onSuccess: () => qc.invalidateQueries({ queryKey: knowledgeKeys.sources(scope, productId) }),
  });
}

export function useRefreshSource(scope: Scope, productId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<unknown>("POST", `${base(scope, productId)}/sources/${encodeURIComponent(id)}/refresh`),
    onSuccess: () => qc.invalidateQueries({ queryKey: knowledgeKeys.sources(scope, productId) }),
  });
}

export function useDeleteSource(scope: Scope, productId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<void>("DELETE", `${base(scope, productId)}/sources/${encodeURIComponent(id)}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: knowledgeKeys.sources(scope, productId) }),
  });
}

export function useKnowledgeSearch(scope: Scope, productId: string) {
  return useMutation({
    mutationFn: (query: string) => api<KnowledgeHit[]>("POST", `${base(scope, productId)}/search`, { body: { query, limit: 8 } }),
  });
}

/** Only http(s) links are rendered as anchors; anything else stays plain text. */
export function safeHttpUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const u = new URL(value);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}
