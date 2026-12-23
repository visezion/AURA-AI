import { useMutation, useQuery, useQueryClient, useInfiniteQuery } from "@tanstack/react-query";
import { api, apiList, workspacePath } from "../../api/client";

type Scope = { tenantId: string; workspaceId: string };
const ws = (s: Scope, rest: string) => workspacePath(s.tenantId, s.workspaceId, `/analytics${rest}`);

export type Site = {
  id: string; product_id: string | null; name: string; site_key: string; domains: string[]; props_allowlist: string[]; status: string;
  retention_days: number; data_through: string | null; version: number; created_at: string; updated_at: string; snippet: string;
};
export type Ranked = { key: string; count: number };
export type SiteSummary = {
  site_id: string; from: string; to: string;
  totals: { pageviews: number; visitors: number; events: number; dropped_events: number };
  timeseries: { day: string; pageviews: number; visitors: number; events: number }[];
  top_pages: Ranked[]; referrers: Ranked[]; utm_sources: Ranked[]; utm_campaigns: Ranked[]; notes: string[];
};
export type TrackedLink = {
  id: string; product_id: string | null; campaign_id: string | null; slug: string; short_url: string; label: string | null; destination_url: string;
  utm_source: string | null; utm_medium: string | null; utm_campaign: string | null; utm_content: string | null; utm_term: string | null;
  status: string; version: number; created_at: string; updated_at: string;
};
export type LinkStats = {
  link_id: string; slug: string; from: string; to: string; totals: { clicks: number; visits: number };
  timeseries: { day: string; clicks: number; unique_visitors: number; visits: number }[]; referrers: Ranked[]; notes: string[];
};
export type Insight = { id: string; kind: string; status: "ok" | "insufficient_data"; statement: string; numbers: Record<string, unknown>; required: Record<string, number> };
export type InsightReport = {
  since: string; product_id: string | null; generated_at: string;
  channels: { channel: string; published_publications: number; observed_publications: number; engagement_total: number; engagement_per_post: number | null; link_clicks: number; site_visits: number; sufficient_engagement: boolean }[];
  campaigns: { campaign: string; link_clicks: number; site_visits: number }[];
  insights: Insight[]; notes: string[];
};

export type SiteInput = { name: string; product_id?: string; domains: string[]; props_allowlist: string[]; retention_days: number };
export type LinkInput = { destination_url: string; label?: string; product_id?: string; utm_source?: string; utm_medium?: string; utm_campaign?: string; utm_content?: string; utm_term?: string };

export const analyticsKeys = {
  all: (s: Scope) => ["analytics", s.tenantId, s.workspaceId] as const,
  sites: (s: Scope) => ["analytics", s.tenantId, s.workspaceId, "sites"] as const,
  summary: (s: Scope, id: string, from: string, to: string) => ["analytics", s.tenantId, s.workspaceId, "summary", id, from, to] as const,
  links: (s: Scope) => ["analytics", s.tenantId, s.workspaceId, "links"] as const,
  linkStats: (s: Scope, id: string) => ["analytics", s.tenantId, s.workspaceId, "link-stats", id] as const,
  insights: (s: Scope, product: string) => ["analytics", s.tenantId, s.workspaceId, "insights", product] as const,
};

export const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
export function rangeDays(days: number): { from: string; to: string } {
  const to = new Date();
  const from = new Date();
  from.setDate(to.getDate() - (days - 1));
  return { from: isoDay(from), to: isoDay(to) };
}

export function useSites(scope: Scope) {
  return useQuery({ queryKey: analyticsKeys.sites(scope), queryFn: ({ signal }) => api<Site[]>("GET", ws(scope, "/sites"), { signal }) });
}
export function useSiteMutations(scope: Scope) {
  const qc = useQueryClient();
  const done = () => qc.invalidateQueries({ queryKey: analyticsKeys.all(scope) });
  return {
    create: useMutation({ mutationFn: ({ body, key }: { body: SiteInput; key: string }) => api<Site>("POST", ws(scope, "/sites"), { body, idempotencyKey: key }), onSuccess: done }),
    update: useMutation({
      mutationFn: ({ site, changes }: { site: Site; changes: Partial<Pick<SiteInput, "name" | "domains" | "props_allowlist" | "retention_days">> & { status?: "active" | "paused" } }) =>
        api<Site>("PATCH", ws(scope, `/sites/${encodeURIComponent(site.id)}`), { body: { version: site.version, ...changes } }),
      onSuccess: done,
      onError: done,
    }),
    remove: useMutation({ mutationFn: (id: string) => api<void>("DELETE", ws(scope, `/sites/${encodeURIComponent(id)}`)), onSuccess: done }),
  };
}
export function useSiteSummary(scope: Scope, id: string, from: string, to: string) {
  return useQuery({
    queryKey: analyticsKeys.summary(scope, id, from, to),
    enabled: !!id,
    queryFn: ({ signal }) => api<SiteSummary>("GET", ws(scope, `/sites/${encodeURIComponent(id)}/summary`), { signal, query: { from, to } }),
  });
}

export function useTrackedLinks(scope: Scope) {
  return useInfiniteQuery({
    queryKey: analyticsKeys.links(scope),
    initialPageParam: "",
    queryFn: ({ pageParam, signal }) => apiList<TrackedLink>(ws(scope, "/links"), { signal, query: { limit: 50, cursor: pageParam } }),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    select: (data) => data.pages.flatMap((page) => page.items),
  });
}
export function useLinkMutations(scope: Scope) {
  const qc = useQueryClient();
  const done = () => qc.invalidateQueries({ queryKey: analyticsKeys.all(scope) });
  return {
    create: useMutation({ mutationFn: ({ body, key }: { body: LinkInput; key: string }) => api<TrackedLink>("POST", ws(scope, "/links"), { body, idempotencyKey: key }), onSuccess: done }),
    update: useMutation({ mutationFn: ({ link, status }: { link: TrackedLink; status: "active" | "archived" }) => api<TrackedLink>("PATCH", ws(scope, `/links/${encodeURIComponent(link.id)}`), { body: { version: link.version, status } }), onSuccess: done, onError: done }),
    remove: useMutation({ mutationFn: (id: string) => api<void>("DELETE", ws(scope, `/links/${encodeURIComponent(id)}`)), onSuccess: done }),
  };
}
export function useLinkStats(scope: Scope, id: string, from: string, to: string) {
  return useQuery({
    queryKey: [...analyticsKeys.linkStats(scope, id), from, to],
    enabled: !!id,
    queryFn: ({ signal }) => api<LinkStats>("GET", ws(scope, `/links/${encodeURIComponent(id)}/stats`), { signal, query: { from, to } }),
  });
}

export function useInsights(scope: Scope, productId: string) {
  return useQuery({
    queryKey: analyticsKeys.insights(scope, productId),
    queryFn: ({ signal }) => api<InsightReport>("GET", ws(scope, "/insights"), { signal, query: { product_id: productId } }),
  });
}
