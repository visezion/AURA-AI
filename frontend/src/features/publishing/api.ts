import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, workspacePath } from "../../api/client";
import type { ChannelConnection, ChannelProvider, Publication, PublicationStatus } from "../../api/types";

type Scope = { tenantId: string; workspaceId: string };
const ws = (s: Scope, rest: string) => workspacePath(s.tenantId, s.workspaceId, rest);

export const channelKeys = {
  providers: ["channel-providers"] as const,
  list: (s: Scope) => ["channels", s.tenantId, s.workspaceId] as const,
};
export const publicationKeys = {
  all: (s: Scope) => ["publications", s.tenantId, s.workspaceId] as const,
  list: (s: Scope, from: string, to: string, status: string) => ["publications", s.tenantId, s.workspaceId, from, to, status] as const,
};

export function useProviders() {
  return useQuery({ queryKey: channelKeys.providers, queryFn: ({ signal }) => api<ChannelProvider[]>("GET", "/channels/providers", { signal }), staleTime: 5 * 60_000 });
}

export function useChannels(scope: Scope) {
  return useQuery({ queryKey: channelKeys.list(scope), queryFn: ({ signal }) => api<ChannelConnection[]>("GET", ws(scope, "/channels"), { signal }) });
}

export function useConnectMastodon(scope: Scope) {
  return useMutation({
    mutationFn: (instance_url: string) => api<{ authorize_url: string }>("POST", ws(scope, "/channels/mastodon/connect"), { body: { instance_url } }),
  });
}

export function useConnectBluesky(scope: Scope) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ body, key }: { body: { handle: string; app_password: string; service_url?: string }; key: string }) =>
      api<unknown>("POST", ws(scope, "/channels/bluesky/connect"), { body, idempotencyKey: key }),
    onSuccess: () => qc.invalidateQueries({ queryKey: channelKeys.list(scope) }),
  });
}

export function useDisconnectChannel(scope: Scope) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<void>("DELETE", ws(scope, `/channels/${encodeURIComponent(id)}`)),
    onSuccess: () => qc.invalidateQueries({ queryKey: channelKeys.list(scope) }),
  });
}

export function usePublications(scope: Scope, range: { from?: string; to?: string; status?: PublicationStatus | "" } = {}) {
  const { from = "", to = "", status = "" } = range;
  return useQuery({
    queryKey: publicationKeys.list(scope, from, to, status),
    queryFn: ({ signal }) => api<Publication[]>("GET", ws(scope, "/publications"), { signal, query: { from, to, status } }),
  });
}

export function useSchedule(scope: Scope) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ body, key }: { body: { content_id: string; channel_id: string; scheduled_at: string | null }; key: string }) =>
      api<Publication>("POST", ws(scope, "/publications"), { body, idempotencyKey: key }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: publicationKeys.all(scope) });
      void qc.invalidateQueries({ queryKey: ["content", scope.tenantId, scope.workspaceId] });
    },
  });
}

export function useCancelPublication(scope: Scope) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<unknown>("POST", ws(scope, `/publications/${encodeURIComponent(id)}/cancel`)),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: publicationKeys.all(scope) });
      void qc.invalidateQueries({ queryKey: ["content", scope.tenantId, scope.workspaceId] });
    },
    onError: () => { void qc.invalidateQueries({ queryKey: publicationKeys.all(scope) }); },
  });
}

export const PUB_TONE: Record<PublicationStatus, "neutral" | "success" | "warning" | "danger" | "info"> = {
  scheduled: "info", publishing: "warning", published: "success", failed: "danger", cancelled: "neutral", blocked: "danger",
};
