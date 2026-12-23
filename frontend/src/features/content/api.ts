import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, workspacePath } from "../../api/client";
import type { AgentRun, ContentChannel, ContentDetail, ContentFormat, ContentPage, ContentStatus } from "../../api/types";
import { isTerminalRun, pollDelay } from "./logic";

type Scope = { tenantId: string; workspaceId: string };

export const contentKeys = {
  all: (s: Scope) => ["content", s.tenantId, s.workspaceId] as const,
  list: (s: Scope, f: ContentFilters) => ["content", s.tenantId, s.workspaceId, "list", f] as const,
  detail: (s: Scope, id: string) => ["content", s.tenantId, s.workspaceId, "detail", id] as const,
  run: (s: Scope, id: string) => ["agent-runs", s.tenantId, s.workspaceId, id] as const,
};
const ws = (s: Scope, rest: string) => workspacePath(s.tenantId, s.workspaceId, rest);

export type ContentFilters = { product_id: string; status: ContentStatus | ""; channel: ContentChannel | "" };

export function useContentList(scope: Scope, filters: ContentFilters) {
  return useInfiniteQuery({
    queryKey: contentKeys.list(scope, filters),
    initialPageParam: "",
    queryFn: ({ pageParam, signal }) => api<ContentPage>("GET", ws(scope, "/content"), { signal, query: { ...filters, limit: 20, cursor: pageParam } }),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
}

export function useContent(scope: Scope, id: string) {
  return useQuery({
    queryKey: contentKeys.detail(scope, id),
    queryFn: ({ signal }) => api<ContentDetail>("GET", ws(scope, `/content/${encodeURIComponent(id)}`), { signal }),
  });
}

export type GenerateInput = { channel: ContentChannel; format: ContentFormat; goal: string; brief?: string; count: number };
export function useGenerate(scope: Scope, productId: string) {
  return useMutation({
    mutationFn: ({ body, key }: { body: GenerateInput; key: string }) =>
      api<{ run_id: string }>("POST", ws(scope, `/products/${encodeURIComponent(productId)}/content/generate`), { body, idempotencyKey: key }),
  });
}

/** Polls an agent run every 2s with gentle backoff until it reaches a terminal status. */
export function useAgentRun(scope: Scope, runId: string | null) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: contentKeys.run(scope, runId ?? ""),
    enabled: !!runId,
    queryFn: async ({ signal }) => {
      const run = await api<AgentRun>("GET", ws(scope, `/agent-runs/${encodeURIComponent(runId!)}`), { signal });
      if (isTerminalRun(run.status)) void qc.invalidateQueries({ queryKey: contentKeys.all(scope) });
      return run;
    },
    refetchInterval: (query) => (query.state.data && isTerminalRun(query.state.data.status) ? false : pollDelay(query.state.dataUpdateCount)),
    staleTime: 0,
  });
}

function useAction<V>(scope: Scope, id: string, fn: (v: V) => Promise<unknown>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSettled: () => qc.invalidateQueries({ queryKey: contentKeys.all(scope) }),
  });
}

export function useContentActions(scope: Scope, id: string) {
  const path = (rest = "") => ws(scope, `/content/${encodeURIComponent(id)}${rest}`);
  const save = useAction(scope, id, (v: { body: string; version: number }) => api("PATCH", path(), { body: v }));
  const submit = useAction(scope, id, (v: { version: number }) => api("POST", path("/submit"), { body: v }));
  const approve = useAction(scope, id, (v: { version: number; note?: string }) => api("POST", path("/approve"), { body: v }));
  const reject = useAction(scope, id, (v: { version: number; reason: string }) => api("POST", path("/reject"), { body: v }));
  const archive = useAction(scope, id, (v: { version: number }) => api("POST", path("/archive"), { body: v }));
  return { save, submit, approve, reject, archive };
}
