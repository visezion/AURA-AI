import { Plus } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { errorMessage } from "../../api/client";
import { useSubmitKey } from "../../api/useSubmitKey";
import { Dialog } from "../../components/Dialog";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, EmptyState, ErrorState, Notice, PageHeader, SelectField, Skeleton, TextArea, TextField } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import { SLUG_PATTERN, suggestSlug, useCreateProduct, useProducts, type StatusFilter } from "./api";

export function ProductsPage() {
  const scope = useScope();
  const [status, setStatus] = useState<StatusFilter>("active");
  const [creating, setCreating] = useState(false);
  const query = useProducts(scope, status);
  const items = query.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <>
      <PageHeader title="Products" description={`Products in ${scope.workspaceName}.`} actions={<Button variant="primary" onClick={() => setCreating(true)}><Plus size={16} /> New product</Button>} />
      <Card>
        <div className="toolbar">
          <SelectField label="Status" value={status} onChange={(e) => setStatus(e.target.value as StatusFilter)}>
            <option value="active">Active</option>
            <option value="archived">Archived</option>
            <option value="all">All</option>
          </SelectField>
        </div>
        {query.isPending ? <Skeleton lines={5} label="Loading products" /> : query.isError ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : items.length === 0 ? (
          <EmptyState title={status === "archived" ? "No archived products" : "No products yet"} action={status !== "archived" ? <Button variant="primary" onClick={() => setCreating(true)}>Register your first product</Button> : undefined}>
            Products hold the profile that marketing work is built from.
          </EmptyState>
        ) : (
          <>
            <div className="table-wrap">
              <table>
                <caption className="sr-only">Products</caption>
                <thead><tr><th scope="col">Name</th><th scope="col">Slug</th><th scope="col">Status</th></tr></thead>
                <tbody>
                  {items.map((p) => (
                    <tr key={p.id}>
                      <td><Link to={`/products/${p.id}`}>{p.name}</Link></td>
                      <td><code>{p.slug}</code></td>
                      <td><Badge tone={p.status === "active" ? "success" : "neutral"}>{p.status}</Badge></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {query.hasNextPage && <div className="more"><Button busy={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>Load more</Button></div>}
          </>
        )}
      </Card>
      <CreateProductDialog open={creating} onClose={() => setCreating(false)} />
    </>
  );
}

function CreateProductDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const scope = useScope();
  const toast = useToast();
  const navigate = useNavigate();
  const key = useSubmitKey();
  const create = useCreateProduct(scope);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [description, setDescription] = useState("");

  const slugError = slug && !SLUG_PATTERN.test(slug) ? "Use lowercase letters, numbers and single hyphens." : slug.length === 1 ? "At least 2 characters." : null;

  const close = () => {
    create.reset();
    onClose();
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (slugError || !name.trim() || slug.length < 2) return;
    create.mutate(
      { body: { slug, name: name.trim(), description: description.trim() }, key: key.get() },
      {
        onSuccess: (product) => {
          key.reset();
          toast.success(`Registered ${product.name}.`);
          setName(""); setSlug(""); setDescription(""); setSlugTouched(false);
          onClose();
          navigate(`/products/${product.id}`);
        },
      },
    );
  };

  return (
    <Dialog open={open} title="New product" onClose={close}>
      <form onSubmit={submit} className="form">
        <TextField label="Name" required maxLength={160} value={name} onChange={(e) => { setName(e.target.value); if (!slugTouched) setSlug(suggestSlug(e.target.value)); }} />
        <TextField label="Slug" required maxLength={80} value={slug} error={slugError} hint="Unique within the workspace. Suggested from the name." onChange={(e) => { setSlugTouched(true); setSlug(e.target.value); }} />
        <TextArea label="Description (optional)" maxLength={1000} rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
        {create.isError && <Notice tone="danger">{errorMessage(create.error)}</Notice>}
        <div className="dialog-foot inline">
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" variant="primary" busy={create.isPending}>Create product</Button>
        </div>
      </form>
    </Dialog>
  );
}
