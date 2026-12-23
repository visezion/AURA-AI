import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { api } from "../api/client";
import type { WorkspaceChoice } from "../api/types";

const KEY = "aura.active";
type Stored = { tenantId: string; workspaceId: string };

function read(): Stored | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Stored>;
    return typeof parsed.tenantId === "string" && typeof parsed.workspaceId === "string" ? (parsed as Stored) : null;
  } catch {
    return null;
  }
}

type TenancyValue = {
  choices: WorkspaceChoice[];
  active: WorkspaceChoice | null;
  isAdmin: boolean;
  setActive: (tenantId: string, workspaceId: string) => void;
  refresh: () => Promise<void>;
};
const TenancyContext = createContext<TenancyValue | null>(null);

export const ADMIN_ROLES = ["owner", "admin"];

export function TenancyProvider({ children, loading, failed }: { children: ReactNode; loading: ReactNode; failed: (retry: () => void) => ReactNode }) {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ["catalog"], queryFn: ({ signal }) => api<WorkspaceChoice[]>("GET", "/catalog/workspaces", { signal }) });
  const [stored, setStored] = useState<Stored | null>(read);

  const choices = query.data ?? [];
  // Only IDs are persisted; they are validated against the server-provided list.
  const active = choices.find((c) => c.tenant_id === stored?.tenantId && c.workspace_id === stored?.workspaceId) ?? choices[0] ?? null;

  const setActive = useCallback((tenantId: string, workspaceId: string) => {
    sessionStorage.setItem(KEY, JSON.stringify({ tenantId, workspaceId }));
    setStored({ tenantId, workspaceId });
  }, []);
  const refresh = useCallback(() => queryClient.invalidateQueries({ queryKey: ["catalog"] }), [queryClient]);

  const value = useMemo<TenancyValue>(
    () => ({ choices, active, isAdmin: !!active && ADMIN_ROLES.includes(active.membership_role), setActive, refresh }),
    [choices, active, setActive, refresh],
  );

  if (query.isPending) return <>{loading}</>;
  if (query.isError) return <>{failed(() => void query.refetch())}</>;
  return (
    <TenancyContext.Provider value={value}>{children}</TenancyContext.Provider>
  );
}

export function useTenancy() {
  const ctx = useContext(TenancyContext);
  if (!ctx) throw new Error("useTenancy must be used inside TenancyProvider");
  return ctx;
}

/** Active scope; throws if none (use only under routes rendered when a workspace exists). */
export function useScope() {
  const { active } = useTenancy();
  if (!active) throw new Error("No active workspace");
  return { tenantId: active.tenant_id, workspaceId: active.workspace_id, tenantName: active.tenant_name, workspaceName: active.workspace_name, role: active.membership_role };
}
