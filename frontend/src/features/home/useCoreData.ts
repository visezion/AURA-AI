import { useQueries, useQuery } from "@tanstack/react-query";
import { api, apiList, tenantPath, workspacePath } from "../../api/client";
import type { AiPolicy, ContentPage, ProductPage, ProviderConfig, Publication } from "../../api/types";
import { useScope, useTenancy } from "../../tenancy/TenancyProvider";
import { useRecentRuns } from "../oversight/api";
import { useChannels } from "../publishing/api";
import { providersKey } from "../settings/ai/ProvidersTab";
import { useSocialSummary } from "../social/api";
import { deriveNextSteps } from "./nextSteps";
import { researchState } from "./runReasons";

type Count = { value: number | null; capped: boolean; loading: boolean; error: boolean };

const count = (q: { isPending: boolean; isError: boolean; data?: { items: unknown[]; next_cursor?: string | null } }): Count => ({
  value: q.data ? q.data.items.length : null,
  capped: !!q.data && (q.data.next_cursor != null || q.data.items.length >= 100),
  loading: q.isPending,
  error: q.isError,
});

/** Every number on the home hero comes from here. Query keys are shared with the rest of the console so nothing is fetched twice. */
export function useCoreData() {
  const scope = useScope();
  const { isAdmin } = useTenancy();
  const ws = (rest: string) => workspacePath(scope.tenantId, scope.workspaceId, rest);

  const products = useQuery({ queryKey: ["products", scope.tenantId, scope.workspaceId, "count"], queryFn: ({ signal }) => api<ProductPage>("GET", ws("/products"), { signal, query: { status: "active", limit: 100 } }) });
  const campaigns = useQuery({ queryKey: ["campaigns", scope.tenantId, scope.workspaceId, "count", "all"], queryFn: ({ signal }) => api<{ items: unknown[]; next_cursor?: string | null }>("GET", ws("/campaigns"), { signal, query: { limit: 100 } }) });
  const review = useQuery({ queryKey: ["content", scope.tenantId, scope.workspaceId, "count", "in_review"], queryFn: ({ signal }) => api<ContentPage>("GET", ws("/content"), { signal, query: { status: "in_review", limit: 100 } }) });
  const leads = useQuery({ queryKey: ["leads", scope.tenantId, scope.workspaceId, "count", "all"], queryFn: ({ signal }) => api<{ items: unknown[]; next_cursor?: string | null }>("GET", ws("/leads"), { signal, query: { limit: 100 } }) });
  const upcoming = useQuery({
    queryKey: ["publications", scope.tenantId, scope.workspaceId, "upcoming"],
    queryFn: ({ signal }) => api<Publication[]>("GET", ws("/publications"), { signal, query: { from: new Date().toISOString(), status: "scheduled" } }),
  });
  const policy = useQuery({ queryKey: ["ai-policy", scope.tenantId], queryFn: ({ signal }) => api<AiPolicy>("GET", tenantPath(scope.tenantId, "/ai-policy"), { signal }), enabled: isAdmin });
  const providers = useQuery({ queryKey: providersKey(scope.tenantId), enabled: isAdmin, queryFn: ({ signal }) => api<ProviderConfig[]>("GET", tenantPath(scope.tenantId, "/ai/providers"), { signal }) });
  const channels = useChannels(scope);
  const runs = useRecentRuns(scope);
  const social = useSocialSummary(scope);

  const productItems = products.data?.items ?? [];
  const probe = productItems.slice(0, 3);
  const sources = useQueries({
    queries: probe.map((p) => ({
      queryKey: ["knowledge", scope.tenantId, scope.workspaceId, p.id, "has-sources"],
      queryFn: ({ signal }: { signal: AbortSignal }) => apiList<{ id: string }>(ws(`/products/${encodeURIComponent(p.id)}/knowledge/sources`), { signal, query: { limit: 1 } }),
    })),
  });
  const sourcesKnown = probe.length === 0 || sources.every((q) => q.isSuccess);
  const withSources = sources.filter((q) => q.data && q.data.items.length > 0).length;

  const steps = deriveNextSteps({
    isAdmin,
    providers: providers.data ? providers.data.length : null,
    productCount: products.data ? productItems.length : null,
    productsWithSources: sourcesKnown ? withSources : sources.some((q) => q.data && q.data.items.length > 0) ? withSources : null,
    firstProductId: productItems[0]?.id,
    channels: channels.data ? channels.data.filter((c) => c.status === "active").length : null,
    campaigns: campaigns.data ? campaigns.data.items.length : null,
  });

  const next = (upcoming.data ?? []).filter((p) => p.scheduled_at).sort((a, b) => (a.scheduled_at ?? "").localeCompare(b.scheduled_at ?? ""))[0];

  return {
    products, campaigns, review, leads, upcoming, policy, providers, channels, runs, social, steps,
    productCount: count(products), campaignCount: count(campaigns), reviewCount: count(review), leadCount: count(leads),
    research: researchState(runs.data?.items),
    nextScheduled: next?.scheduled_at ?? null,
    scheduledCount: upcoming.data ? upcoming.data.length : null,
  };
}

export const formatCount = (c: Count): string => (c.value === null ? "-" : c.capped ? `${c.value}+` : String(c.value));
