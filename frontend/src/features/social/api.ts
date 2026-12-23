import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, apiList, workspacePath } from "../../api/client";
import type { Engagement, EngagementKind, EngagementStatus, ReplyDraft, SocialSummary } from "../../api/types";

type Scope = { tenantId: string; workspaceId: string };
const social = (s: Scope, rest: string) => workspacePath(s.tenantId, s.workspaceId, `/social${rest}`);

export type InboxFilter = { status: EngagementStatus | ""; kind: EngagementKind | ""; channelId: string };
export const EMPTY_FILTER: InboxFilter = { status: "new", kind: "", channelId: "" };

export const socialKeys = {
  all: (s: Scope) => ["social", s.tenantId, s.workspaceId] as const,
  inbox: (s: Scope, f: InboxFilter, limit: number) => ["social", s.tenantId, s.workspaceId, "inbox", f.status, f.kind, f.channelId, limit] as const,
  summary: (s: Scope) => ["social", s.tenantId, s.workspaceId, "summary"] as const,
};

/** Kinds that carry text a person wrote to us; only these can be answered. */
export const REPLYABLE: EngagementKind[] = ["mention", "reply", "quote"];

export const KIND_LABEL: Record<EngagementKind, string> = {
  mention: "Mentioned you", reply: "Replied", quote: "Quoted you", like: "Liked", repost: "Boosted", follow: "Followed you",
};

export function useInbox(scope: Scope, filter: InboxFilter, limit = 5) {
  return useQuery({
    queryKey: socialKeys.inbox(scope, filter, limit),
    queryFn: ({ signal }) => apiList<Engagement>(social(scope, "/inbox"), { signal, query: { status: filter.status, kind: filter.kind, channel_id: filter.channelId, limit } }),
    refetchInterval: 60_000,
  });
}

export function useSocialSummary(scope: Scope) {
  return useQuery({ queryKey: socialKeys.summary(scope), queryFn: ({ signal }) => api<SocialSummary>("GET", social(scope, "/summary"), { signal }), refetchInterval: 60_000 });
}

export function useSetEngagementStatus(scope: Scope) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ item, status }: { item: Engagement; status: EngagementStatus }) =>
      api<Engagement>("POST", social(scope, `/inbox/${encodeURIComponent(item.id)}/status`), { body: { status, expected_version: item.version } }),
    onSettled: () => qc.invalidateQueries({ queryKey: socialKeys.all(scope) }),
  });
}

export function useReplyDraft(scope: Scope) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, productId }: { id: string; productId: string }) =>
      api<ReplyDraft>("POST", social(scope, `/inbox/${encodeURIComponent(id)}/reply-draft`), { body: { product_id: productId } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: socialKeys.all(scope) });
      void qc.invalidateQueries({ queryKey: ["content", scope.tenantId, scope.workspaceId] });
    },
  });
}

export function useSyncInbox(scope: Scope) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<{ queued: number }>("POST", social(scope, "/inbox/sync")),
    // Sync jobs run in the background; look again shortly instead of waiting on them.
    onSuccess: () => { window.setTimeout(() => void qc.invalidateQueries({ queryKey: socialKeys.all(scope) }), 4000); },
  });
}

/** Http(s) links only: engagement URLs come from third parties. */
export function safeLink(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}
