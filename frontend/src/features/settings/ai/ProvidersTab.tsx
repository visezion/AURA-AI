import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { api, tenantPath } from "../../../api/client";
import type { ProviderConfig, ProviderHealth } from "../../../api/types";
import { ConfirmDialog } from "../../../components/ConfirmDialog";
import { Dialog } from "../../../components/Dialog";
import { useToast } from "../../../components/Toast";
import { Badge, Button, Card, EmptyState, ErrorState, Notice, Skeleton, TextField } from "../../../components/ui";
import { useSubmitKey } from "../../../api/useSubmitKey";
import { AddProviderDialog } from "./AddProviderDialog";
import { aiErrorMessage, BILLING_LABELS, type ModelSpec, type ProbeResult, type ProviderCatalog } from "./aiApi";
import { cleanModels, ModelsEditor } from "./ModelsEditor";

export const providersKey = (tenantId: string) => ["ai-providers", tenantId];

/** PUT body that preserves every stored field (update replaces the whole configuration). */
function updateBody(p: ProviderConfig, patch: { enabled?: boolean; models?: ModelSpec[] } = {}) {
  return {
    display_name: p.display_name, base_url: p.base_url, preset_key: p.preset_key, settings: p.settings,
    billing_mode: p.billing_mode, locality: p.locality, allowed_classifications: p.allowed_classifications,
    models: patch.models ?? p.models, allowance_remaining: p.allowance_remaining ?? null,
    enabled: patch.enabled ?? p.enabled, expected_version: p.version,
  };
}

function credentialLabel(p: ProviderConfig): string {
  if (p.credential_kind === "secret") return "API key stored encrypted";
  if (p.credential_kind === "env") return "Key from server environment";
  return "No key";
}

export function ProvidersTab({ tenantId }: { tenantId: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const key = providersKey(tenantId);
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => api<ProviderConfig[]>("GET", tenantPath(tenantId, "/ai/providers"), { signal }) });
  const catalog = useQuery({ queryKey: ["ai-catalog", tenantId], queryFn: ({ signal }) => api<ProviderCatalog>("GET", tenantPath(tenantId, "/ai/catalog"), { signal }), staleTime: 300_000 });
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<ProviderConfig | null>(null);
  const [rotating, setRotating] = useState<ProviderConfig | null>(null);
  const [editing, setEditing] = useState<ProviderConfig | null>(null);
  const [health, setHealth] = useState<Record<string, { pending?: boolean; result?: ProviderHealth; error?: string }>>({});
  const refresh = () => void qc.invalidateQueries({ queryKey: key });

  const toggle = useMutation({
    mutationFn: (p: ProviderConfig) => api("PUT", tenantPath(tenantId, `/ai/providers/${p.id}`), { body: updateBody(p, { enabled: !p.enabled }), idempotencyKey: crypto.randomUUID() }),
    onSuccess: refresh,
    onError: (e) => { toast.error(aiErrorMessage(e)); refresh(); },
  });
  const remove = useMutation({
    mutationFn: (p: ProviderConfig) => api("DELETE", tenantPath(tenantId, `/ai/providers/${p.id}`), { idempotencyKey: crypto.randomUUID() }),
    onSuccess: () => { toast.success("Provider removed and its stored key deleted."); setDeleting(null); refresh(); void qc.invalidateQueries({ queryKey: ["ai-agents", tenantId] }); },
  });
  const check = async (p: ProviderConfig) => {
    setHealth((h) => ({ ...h, [p.id]: { pending: true } }));
    try {
      const result = await api<ProviderHealth>("POST", tenantPath(tenantId, `/ai/providers/${p.id}/health`), { idempotencyKey: crypto.randomUUID() });
      setHealth((h) => ({ ...h, [p.id]: { result } }));
    } catch (e) {
      setHealth((h) => ({ ...h, [p.id]: { error: aiErrorMessage(e) } }));
    }
  };

  return (
    <Card title="AI providers" actions={<Button variant="primary" disabled={!catalog.data} onClick={() => setAdding(true)}>Add AI provider</Button>}>
      <p className="muted">Connect Claude, OpenAI, Gemini and other AI services. Paste an API key once: it is encrypted, never shown again, and used only to call that provider.</p>
      {catalog.isError && <Notice tone="warning">The provider catalog could not be loaded, so new providers cannot be added right now.</Notice>}
      {query.isPending ? <Skeleton label="Loading providers" /> : query.isError ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : query.data.length === 0 ? (
        <EmptyState title="No AI providers connected" action={<Button variant="primary" disabled={!catalog.data} onClick={() => setAdding(true)}>Add your first AI provider</Button>}>
          Pick a provider, paste its key, test the connection, and you are done. With none connected, AI requests are refused.
        </EmptyState>
      ) : (
        <ul className="provider-list">
          {query.data.map((p) => {
            const h = health[p.id];
            const usesKey = p.connector_type !== "ollama" && p.connector_type !== "fake";
            return (
              <li key={p.id} className="provider">
                <div className="provider-main">
                  <strong>{p.display_name}</strong>
                  <span className="muted small">{p.preset_key ?? p.connector_type}{p.base_url ? ` - ${p.base_url}` : ""}</span>
                  <span className="muted small">{credentialLabel(p)} - {BILLING_LABELS[p.billing_mode] ?? p.billing_mode} - {p.models.length} model{p.models.length === 1 ? "" : "s"}</span>
                  <div><Badge tone={p.enabled ? "success" : "neutral"}>{p.enabled ? "enabled" : "disabled"}</Badge></div>
                  <div aria-live="polite">
                    {h?.pending && <span className="muted small">Checking...</span>}
                    {h?.error && <span className="field-error">{h.error}</span>}
                    {h?.result && (
                      <Badge tone={h.result.healthy ? "success" : "danger"}>
                        {h.result.healthy ? "healthy" : "unhealthy"}{typeof h.result.latency_ms === "number" ? ` (${Math.round(h.result.latency_ms)} ms)` : ""}
                      </Badge>
                    )}
                    {h?.result?.detail && <span className="muted small"> {String(h.result.detail)}</span>}
                    {!h && p.last_health_status && <span className="muted small">Last check: {p.last_health_status}</span>}
                  </div>
                </div>
                <div className="row-actions">
                  <Button onClick={() => void check(p)} disabled={h?.pending}>Test connection</Button>
                  <Button onClick={() => setEditing(p)}>Models</Button>
                  {usesKey && <Button onClick={() => setRotating(p)}>Rotate key</Button>}
                  <Button onClick={() => toggle.mutate(p)} disabled={toggle.isPending}>{p.enabled ? "Disable" : "Enable"}</Button>
                  <Button variant="danger" onClick={() => setDeleting(p)}>Remove</Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {adding && catalog.data && <AddProviderDialog tenantId={tenantId} catalog={catalog.data} onClose={() => setAdding(false)} onDone={refresh} />}
      {rotating && <RotateKeyDialog tenantId={tenantId} provider={rotating} onClose={() => setRotating(null)} onDone={refresh} />}
      {editing && <ModelsDialog tenantId={tenantId} provider={editing} onClose={() => setEditing(null)} onDone={refresh} />}
      <ConfirmDialog open={!!deleting} title="Remove provider?" confirmLabel="Remove" danger busy={remove.isPending} error={remove.error} onConfirm={() => deleting && remove.mutate(deleting)} onClose={() => { remove.reset(); setDeleting(null); }}>
        {deleting?.display_name} will no longer be used, its stored API key is deleted, and agents assigned to it return to automatic routing.
      </ConfirmDialog>
    </Card>
  );
}

function RotateKeyDialog({ tenantId, provider, onClose, onDone }: { tenantId: string; provider: ProviderConfig; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const submitKey = useSubmitKey();
  const [apiKey, setApiKey] = useState("");
  const rotate = useMutation({
    mutationFn: () => {
      const body = { api_key: apiKey.trim() };
      return api("POST", tenantPath(tenantId, `/ai/providers/${provider.id}/rotate-key`), { body, idempotencyKey: submitKey.get(body) });
    },
    onSuccess: () => { submitKey.reset(); setApiKey(""); toast.success("API key replaced."); onDone(); onClose(); },
  });
  return (
    <Dialog open title={`Rotate key for ${provider.display_name}`} onClose={onClose}>
      <form className="form" onSubmit={(e: FormEvent) => { e.preventDefault(); if (apiKey.trim()) rotate.mutate(); }}>
        <p className="muted">The new key replaces the old one immediately. Revoke the old key at the provider afterwards.</p>
        <TextField label="New API key" type="password" autoComplete="off" spellCheck={false} required value={apiKey} onChange={(e) => setApiKey(e.target.value)} hint="Stored encrypted and never displayed again." />
        {rotate.isError && <Notice tone="danger">{aiErrorMessage(rotate.error)}</Notice>}
        <div className="dialog-foot inline"><Button onClick={onClose}>Cancel</Button><Button type="submit" variant="primary" busy={rotate.isPending} disabled={!apiKey.trim()}>Replace key</Button></div>
      </form>
    </Dialog>
  );
}

function ModelsDialog({ tenantId, provider, onClose, onDone }: { tenantId: string; provider: ProviderConfig; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [models, setModels] = useState<ModelSpec[]>(provider.models.map((m) => ({ ...m, capabilities: m.capabilities as ModelSpec["capabilities"] })));
  const [found, setFound] = useState<ProbeResult | null>(null);
  const discover = useMutation({
    mutationFn: () => api<ProbeResult>("POST", tenantPath(tenantId, `/ai/providers/${provider.id}/discover-models`), { idempotencyKey: crypto.randomUUID() }),
    onSuccess: (r) => setFound(r),
  });
  const save = useMutation({
    mutationFn: () => api("PUT", tenantPath(tenantId, `/ai/providers/${provider.id}`), { body: updateBody(provider, { models: cleanModels(models) as never }), idempotencyKey: crypto.randomUUID() }),
    onSuccess: () => { toast.success("Models saved."); onDone(); onClose(); },
  });
  const have = new Set(models.map((m) => m.id));
  const addable = found?.models.filter((d) => !have.has(d.model.id)) ?? [];
  return (
    <Dialog open title={`Models for ${provider.display_name}`} onClose={onClose}>
      <div className="ai-dialog-body">
        <ModelsEditor models={models} onChange={setModels} />
        <div className="test-result">
          <Button onClick={() => discover.mutate()} busy={discover.isPending}>Discover models</Button>
          {discover.isError && <span className="field-error">{aiErrorMessage(discover.error)}</span>}
          {found && !found.healthy && <span className="field-error">{found.detail}</span>}
          {found?.healthy && found.discovery !== "ok" && <span className="muted small">Discovery is not available for this provider ({found.discovery}).</span>}
        </div>
        {addable.length > 0 && (
          <fieldset>
            <legend>{addable.length} more available</legend>
            <div className="checks" style={{ maxHeight: "10rem", overflowY: "auto" }}>
              {addable.map((d) => <Button key={d.model.id} onClick={() => setModels((m) => [...m, d.model])}>Add {d.model.id}{d.limits_known ? "" : " *"}</Button>)}
            </div>
            <p className="hint">* limits are unknown; check the context and output values.</p>
          </fieldset>
        )}
        {save.isError && <Notice tone="danger">{aiErrorMessage(save.error)}</Notice>}
        <div className="dialog-foot inline"><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={() => save.mutate()}>Save models</Button></div>
      </div>
    </Dialog>
  );
}
