import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, workspacePath } from "../../api/client";
import type { Product, ProductPage, ProductProfile } from "../../api/types";

export type StatusFilter = "active" | "archived" | "all";
type Scope = { tenantId: string; workspaceId: string };

export const productKeys = {
  all: (s: Scope) => ["products", s.tenantId, s.workspaceId] as const,
  list: (s: Scope, status: StatusFilter) => ["products", s.tenantId, s.workspaceId, "list", status] as const,
  detail: (s: Scope, id: string) => ["products", s.tenantId, s.workspaceId, "detail", id] as const,
};

const PAGE = 20;

export function useProducts(scope: Scope, status: StatusFilter) {
  return useInfiniteQuery({
    queryKey: productKeys.list(scope, status),
    initialPageParam: "",
    queryFn: ({ pageParam, signal }) =>
      api<ProductPage>("GET", workspacePath(scope.tenantId, scope.workspaceId, "/products"), { signal, query: { status, limit: PAGE, cursor: pageParam } }),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
}

export function useProduct(scope: Scope, id: string) {
  return useQuery({
    queryKey: productKeys.detail(scope, id),
    queryFn: ({ signal }) => api<Product>("GET", workspacePath(scope.tenantId, scope.workspaceId, `/products/${encodeURIComponent(id)}`), { signal }),
  });
}

export function useCreateProduct(scope: Scope) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ body, key }: { body: { slug: string; name: string; description: string }; key: string }) =>
      api<Product>("POST", workspacePath(scope.tenantId, scope.workspaceId, "/products"), { body, idempotencyKey: key }),
    onSuccess: () => qc.invalidateQueries({ queryKey: productKeys.all(scope) }),
  });
}

export function useUpdateProduct(scope: Scope, id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { name?: string; description?: string; version: number }) =>
      api<Product>("PATCH", workspacePath(scope.tenantId, scope.workspaceId, `/products/${encodeURIComponent(id)}`), { body }),
    onSettled: () => qc.invalidateQueries({ queryKey: productKeys.all(scope) }),
  });
}

export function useProductLifecycle(scope: Scope, id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ action, version }: { action: "archive" | "restore"; version: number }) =>
      api<Product>("POST", workspacePath(scope.tenantId, scope.workspaceId, `/products/${encodeURIComponent(id)}/${action}`), { body: { version } }),
    onSettled: () => qc.invalidateQueries({ queryKey: productKeys.all(scope) }),
  });
}

export type ProfileInput = Omit<ProductProfile, "version"> & { version: number };
export function useSaveProfile(scope: Scope, id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: ProfileInput) => api<ProductProfile>("PUT", workspacePath(scope.tenantId, scope.workspaceId, `/products/${encodeURIComponent(id)}/profile`), { body }),
    onSettled: () => qc.invalidateQueries({ queryKey: productKeys.all(scope) }),
  });
}

export function suggestSlug(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}
export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** BCP 47 style language tag, mirrors the backend profile validator. */
export const LANGUAGE_TAG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
