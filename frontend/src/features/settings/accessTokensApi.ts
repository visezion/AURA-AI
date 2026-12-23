import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, workspacePath } from "../../api/client";

export type TokenScope =
  | "workspace:read"
  | "knowledge:read"
  | "knowledge:write"
  | "research:run"
  | "content:write"
  | "content:approve"
  | "campaigns:write"
  | "publish:schedule";
export type TokenRole = "viewer" | "operator" | "admin";

export type AccessToken = {
  id: string;
  name: string;
  role: string;
  scopes: string[];
  status: "active" | "expired" | "revoked";
  expires_at: string;
  created_at: string;
  last_used_at: string | null;
  last_used_ip: string | null;
  last_client_name?: string | null;
  last_client_version?: string | null;
  last_client_at?: string | null;
  revoked_at: string | null;
  created_by_me: boolean;
};
export type AccessTokenCreated = {
  id: string;
  name: string;
  role: string;
  scopes: string[];
  status: "active" | "expired" | "revoked";
  expires_at: string;
  created_at: string;
  last_used_at: string | null;
  last_used_ip: string | null;
  last_client_name?: string | null;
  last_client_version?: string | null;
  last_client_at?: string | null;
  revoked_at: string | null;
  created_by_me: boolean;
  token: string;
};
export type AccessTokenInput = { name: string; role: TokenRole; scopes: TokenScope[]; expires_in_days: number };

export const SCOPES: { value: TokenScope; label: string; help: string; write: boolean; sensitive?: boolean }[] = [
  { value: "workspace:read", label: "Read workspace", help: "Products, content, research, campaigns, publications and analytics.", write: false },
  { value: "knowledge:read", label: "Search knowledge", help: "Read-only knowledge search without the rest of the workspace.", write: false },
  { value: "knowledge:write", label: "Add knowledge", help: "Add text to a product's knowledge base.", write: true },
  { value: "research:run", label: "Run research", help: "Start market, audience, competitor and SEO research runs.", write: true },
  { value: "content:write", label: "Draft content", help: "Generate drafts, submit your own drafts, edit and submit for review.", write: true },
  { value: "campaigns:write", label: "Plan campaigns", help: "Create campaigns and request strategy plans.", write: true },
  { value: "content:approve", label: "Approve content", help: "Approve content in review. Approval policy and QA checks still apply.", write: true, sensitive: true },
  { value: "publish:schedule", label: "Schedule publishing", help: "Schedule approved content on connected channels. Policy and limits still apply.", write: true, sensitive: true },
];
export const DEFAULT_SCOPES: TokenScope[] = ["workspace:read", "content:write", "research:run"];
export const ROLE_RANK: Record<string, number> = { viewer: 0, operator: 1, admin: 2, owner: 3 };

type Scope = { tenantId: string; workspaceId: string };
const path = (s: Scope, rest = "") => workspacePath(s.tenantId, s.workspaceId, `/access-tokens${rest}`);
const key = (s: Scope) => ["access-tokens", s.tenantId, s.workspaceId] as const;

export function useAccessTokens(scope: Scope, refetchInterval: number | false = false) {
  return useQuery({ queryKey: key(scope), refetchInterval, queryFn: ({ signal }) => api<AccessToken[]>("GET", path(scope), { signal }) });
}

export function useCreateAccessToken(scope: Scope) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: AccessTokenInput) => api<AccessTokenCreated>("POST", path(scope), { body: input }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: key(scope) }),
  });
}

export function useRevokeAccessToken(scope: Scope) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<void>("DELETE", path(scope, `/${encodeURIComponent(id)}`)),
    onSuccess: () => void qc.invalidateQueries({ queryKey: key(scope) }),
  });
}

/** Maps backend error codes to plain sentences for the create dialog. */
export function accessTokenError(code: string | undefined, fallback: string): string {
  switch (code) {
    case "role_exceeds_membership": return "You cannot create a token with a higher role than your own.";
    case "scope_exceeds_role": return "A viewer token can only have read scopes.";
    case "token_limit_reached": return "You already have the maximum number of active tokens in this workspace. Revoke one first.";
    case "secret_store_unavailable": return "The server key store is not configured, so tokens cannot be issued.";
    default: return fallback;
  }
}
