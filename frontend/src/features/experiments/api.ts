import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, apiList, workspacePath } from "../../api/client";
import type { Experiment, ExperimentDecision, ExperimentInput, ExperimentMetricInfo, ExperimentResults, ExperimentStatus } from "../../api/types";

type Scope = { tenantId: string; workspaceId: string };
const ws = (s: Scope, rest: string) => workspacePath(s.tenantId, s.workspaceId, `/experiments${rest}`);

export const experimentKeys = {
  all: (s: Scope) => ["experiments", s.tenantId, s.workspaceId] as const,
  list: (s: Scope, status: string) => ["experiments", s.tenantId, s.workspaceId, "list", status] as const,
  detail: (s: Scope, id: string) => ["experiments", s.tenantId, s.workspaceId, "detail", id] as const,
  results: (s: Scope, id: string) => ["experiments", s.tenantId, s.workspaceId, "results", id] as const,
  metrics: (s: Scope) => ["experiments", s.tenantId, s.workspaceId, "metrics"] as const,
};

export function useExperiments(scope: Scope, status: ExperimentStatus | "") {
  return useInfiniteQuery({
    queryKey: experimentKeys.list(scope, status),
    initialPageParam: "",
    queryFn: ({ pageParam, signal }) => apiList<Experiment>(ws(scope, ""), { signal, query: { status, limit: 50, cursor: pageParam } }),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    select: (data) => ({ items: data.pages.flatMap((page) => page.items) }),
  });
}

export function useExperiment(scope: Scope, id: string) {
  return useQuery({
    queryKey: experimentKeys.detail(scope, id),
    queryFn: ({ signal }) => api<Experiment>("GET", ws(scope, `/${encodeURIComponent(id)}`), { signal }),
  });
}

/** Live results; refreshed while the experiment is still collecting data. */
export function useExperimentResults(scope: Scope, id: string, live: boolean) {
  return useQuery({
    queryKey: experimentKeys.results(scope, id),
    refetchInterval: live ? 60_000 : false,
    queryFn: ({ signal }) => api<ExperimentResults>("GET", ws(scope, `/${encodeURIComponent(id)}/results`), { signal }),
  });
}

export function useExperimentMetrics(scope: Scope) {
  return useQuery({
    queryKey: experimentKeys.metrics(scope),
    staleTime: 10 * 60_000,
    queryFn: ({ signal }) => api<ExperimentMetricInfo[]>("GET", ws(scope, "/metrics"), { signal }),
  });
}

export function useCreateExperiment(scope: Scope) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ body, key }: { body: ExperimentInput; key: string }) => api<Experiment>("POST", ws(scope, ""), { body, idempotencyKey: key }),
    onSettled: () => qc.invalidateQueries({ queryKey: experimentKeys.all(scope) }),
  });
}

export function useExperimentAction(scope: Scope, id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { action: "start" } | { action: "stop" } | { action: "conclude"; decision: ExperimentDecision; note: string }) => {
      if (input.action === "start") return api<Experiment>("POST", ws(scope, `/${encodeURIComponent(id)}/start`));
      if (input.action === "stop") return api<Experiment>("POST", ws(scope, `/${encodeURIComponent(id)}/stop`));
      return api<Experiment>("POST", ws(scope, `/${encodeURIComponent(id)}/conclude`), { body: { decision: input.decision, note: input.note } });
    },
    onSettled: () => qc.invalidateQueries({ queryKey: experimentKeys.all(scope) }),
  });
}

export function useDeleteExperiment(scope: Scope, id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<void>("DELETE", ws(scope, `/${encodeURIComponent(id)}`)),
    onSettled: () => qc.invalidateQueries({ queryKey: experimentKeys.all(scope) }),
  });
}
