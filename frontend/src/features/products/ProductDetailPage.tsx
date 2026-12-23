import { Archive, ArrowLeft, RotateCcw } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Link, useParams } from "react-router-dom";
import { errorMessage } from "../../api/client";
import type { Product } from "../../api/types";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { TagInput } from "../../components/TagInput";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, ErrorState, Notice, PageHeader, Skeleton, TextArea, TextField } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import { KnowledgeTab } from "../knowledge/KnowledgeTab";
import { LANGUAGE_TAG, useProduct, useProductLifecycle, useSaveProfile, useUpdateProduct } from "./api";

export function ProductDetailPage() {
  const { productId = "" } = useParams();
  const scope = useScope();
  const query = useProduct(scope, productId);

  if (query.isPending) return <Skeleton lines={6} label="Loading product" />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} title="Could not load product" />;
  return <ProductDetail product={query.data} />;
}

function ProductDetail({ product }: { product: Product }) {
  const scope = useScope();
  const toast = useToast();
  const lifecycle = useProductLifecycle(scope, product.id);
  const [confirming, setConfirming] = useState(false);
  const archived = product.status !== "active";
  const [tab, setTab] = useState<"details" | "knowledge">("details");
  const canWrite = scope.role !== "viewer";

  const run = () =>
    lifecycle.mutate(
      { action: archived ? "restore" : "archive", version: product.version },
      { onSuccess: () => { setConfirming(false); toast.success(archived ? "Product restored." : "Product archived."); } },
    );

  return (
    <>
      <p><Link to="/products" className="back"><ArrowLeft size={14} /> All products</Link></p>
      <PageHeader
        title={product.name}
        description={product.slug}
        actions={
          <>
            <Badge tone={archived ? "neutral" : "success"}>{product.status}</Badge>
            {canWrite && (
              <Button variant={archived ? "secondary" : "danger"} onClick={() => setConfirming(true)}>
                {archived ? <><RotateCcw size={16} /> Restore</> : <><Archive size={16} /> Archive</>}
              </Button>
            )}
          </>
        }
      />
      {archived && <Notice tone="warning">This product is archived and read-only. Restore it to edit its details or profile.</Notice>}
      <div className="tabs" role="tablist" aria-label="Product sections">
        {(["details", "knowledge"] as const).map((t) => (
          <button key={t} type="button" role="tab" id={`tab-${t}`} aria-selected={tab === t} aria-controls={`panel-${t}`} className={`tab-btn${tab === t ? " active" : ""}`} onClick={() => setTab(t)}>
            {t === "details" ? "Details" : "Knowledge"}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
        {tab === "details" ? (
          <>
            <BasicsForm key={`b${product.version}`} product={product} readOnly={archived || !canWrite} />
            <ProfileForm key={`p${product.profile?.version ?? 0}-${product.version}`} product={product} readOnly={archived || !canWrite} />
          </>
        ) : <KnowledgeTab productId={product.id} canWrite={canWrite} />}
      </div>
      <ConfirmDialog
        open={confirming}
        title={archived ? "Restore product?" : "Archive product?"}
        confirmLabel={archived ? "Restore" : "Archive"}
        danger={!archived}
        busy={lifecycle.isPending}
        error={lifecycle.error}
        onConfirm={run}
        onClose={() => { lifecycle.reset(); setConfirming(false); }}
      >
        {archived ? `${product.name} will return to your active products.` : `${product.name} will be hidden from the active list. Nothing is deleted and you can restore it later.`}
      </ConfirmDialog>
    </>
  );
}

function BasicsForm({ product, readOnly }: { product: Product; readOnly: boolean }) {
  const scope = useScope();
  const toast = useToast();
  const update = useUpdateProduct(scope, product.id);
  const [name, setName] = useState(product.name);
  const [description, setDescription] = useState(product.description ?? "");
  const dirty = name !== product.name || description !== (product.description ?? "");

  const submit = (event: FormEvent) => {
    event.preventDefault();
    update.mutate({ name: name.trim(), description: description.trim(), version: product.version }, { onSuccess: () => toast.success("Product saved.") });
  };
  return (
    <Card title="Details">
      <form className="form" onSubmit={submit}>
        <fieldset disabled={readOnly} className="form" style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <TextField label="Name" required maxLength={160} value={name} onChange={(e) => setName(e.target.value)} />
        <TextArea label="Description" rows={3} maxLength={1000} value={description} onChange={(e) => setDescription(e.target.value)} />
        </fieldset>
        {update.isError && <Notice tone="danger">{errorMessage(update.error)}</Notice>}
        {!readOnly && <div><Button type="submit" variant="primary" disabled={!dirty || !name.trim()} busy={update.isPending}>Save details</Button></div>}
      </form>
    </Card>
  );
}

function ProfileForm({ product, readOnly }: { product: Product; readOnly: boolean }) {
  const scope = useScope();
  const toast = useToast();
  const save = useSaveProfile(scope, product.id);
  const profile = product.profile;
  const [website, setWebsite] = useState(profile?.website_url ?? "");
  const [value, setValue] = useState(profile?.value_proposition ?? "");
  const [audiences, setAudiences] = useState<string[]>(profile?.target_audiences ?? []);
  const [tone, setTone] = useState(profile?.tone ?? "");
  const [languages, setLanguages] = useState<string[]>(profile?.languages ?? []);
  const [urlError, setUrlError] = useState<string | null>(null);
  const [langError, setLangError] = useState<string | null>(null);
  useEffect(() => setUrlError(null), [website]);
  useEffect(() => setLangError(null), [languages]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (website.trim()) {
      try {
        const u = new URL(website.trim());
        if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("scheme");
      } catch {
        setUrlError("Enter a full http(s) URL, for example https://example.com.");
        return;
      }
    }
    const badLang = languages.find((l) => !LANGUAGE_TAG.test(l));
    if (badLang) {
      setLangError(`"${badLang}" is not a valid language tag. Use tags such as en, fr or pt-BR.`);
      return;
    }
    save.mutate(
      { website_url: website.trim() || null, value_proposition: value.trim() || null, target_audiences: audiences.slice(0, 20), tone: tone.trim() || null, languages, version: profile?.version ?? 0 },
      { onSuccess: () => toast.success("Profile saved.") },
    );
  };

  return (
    <Card title="Marketing profile">
      <p className="muted">Agents and drafts use this profile as context. Keep it factual.</p>
      <form className="form" onSubmit={submit}>
        <fieldset disabled={readOnly} className="form" style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <TextField label="Website" type="url" inputMode="url" placeholder="https://example.com" value={website} error={urlError} onChange={(e) => setWebsite(e.target.value)} />
        <TextArea label="Value proposition" rows={3} maxLength={2000} value={value} onChange={(e) => setValue(e.target.value)} />
        <TagInput label="Target audiences" value={audiences} onChange={setAudiences} hint="Press Enter or comma to add." />
        <TextField label="Tone of voice" maxLength={200} placeholder="e.g. confident, warm, plain-spoken" value={tone} onChange={(e) => setTone(e.target.value)} />
        <TagInput label="Languages" value={languages} onChange={setLanguages} hint="BCP 47 tags, for example en, fr, pt-BR." />
        </fieldset>
        {langError && <Notice tone="danger">{langError}</Notice>}
        {save.isError && <Notice tone="danger">{errorMessage(save.error)}</Notice>}
        {!readOnly && <div><Button type="submit" variant="primary" busy={save.isPending}>Save profile</Button></div>}
      </form>
    </Card>
  );
}
