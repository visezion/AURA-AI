import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { Product } from "../api/types";
import { useProducts } from "../features/products/api";
import { useScope } from "../tenancy/TenancyProvider";
import { EmptyState, ErrorState, Skeleton, SelectField } from "./ui";

const key = (tenantId: string, workspaceId: string) => `aura.product.${tenantId}.${workspaceId}`;

/** Active product for product-scoped modules. The id is validated against the server list and kept per workspace in sessionStorage. */
export function useActiveProduct() {
  const scope = useScope();
  const query = useProducts(scope, "active");
  const products: Product[] = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);
  const [stored, setStored] = useState<string>(() => sessionStorage.getItem(key(scope.tenantId, scope.workspaceId)) ?? "");
  useEffect(() => setStored(sessionStorage.getItem(key(scope.tenantId, scope.workspaceId)) ?? ""), [scope.tenantId, scope.workspaceId]);
  const product = products.find((p) => p.id === stored) ?? products[0] ?? null;
  const select = (id: string) => {
    sessionStorage.setItem(key(scope.tenantId, scope.workspaceId), id);
    setStored(id);
  };
  return { product, products, select, query };
}

export function ProductPicker({ products, value, onChange }: { products: Product[]; value: string; onChange: (id: string) => void }) {
  return (
    <div className="picker">
      <SelectField label="Product" value={value} onChange={(e) => onChange(e.target.value)}>
        {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </SelectField>
    </div>
  );
}

/** Renders the product picker and, for the selected product, the module content. */
export function ProductGate({ children }: { children: (product: Product) => ReactNode }) {
  const { product, products, select, query } = useActiveProduct();
  if (query.isPending) return <Skeleton lines={3} label="Loading products" />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} title="Could not load products" />;
  if (!product) {
    return (
      <EmptyState title="Register a product first" action={<Link className="btn btn-primary" to="/products">Go to Products</Link>}>
        This module works on one product at a time. Create a product and add knowledge sources to it, then come back.
      </EmptyState>
    );
  }
  return (
    <>
      <ProductPicker products={products} value={product.id} onChange={select} />
      {children(product)}
    </>
  );
}
