import { useQuery } from "@tanstack/react-query";
import { api, workspacePath } from "../../api/client";
import type { GrowthSummary } from "../../api/types";

type Scope = { tenantId: string; workspaceId: string };

export const growthKeys = {
  summary: (s: Scope, product: string, from: string, to: string) => ["growth", s.tenantId, s.workspaceId, product, from, to] as const,
};

export function useGrowthSummary(scope: Scope, product: string, from: string, to: string) {
  return useQuery({
    queryKey: growthKeys.summary(scope, product, from, to),
    queryFn: ({ signal }) => api<GrowthSummary>("GET", workspacePath(scope.tenantId, scope.workspaceId, "/growth/summary"), { signal, query: { product_id: product, from, to } }),
  });
}
