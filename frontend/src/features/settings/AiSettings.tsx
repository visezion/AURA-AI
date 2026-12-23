import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { api, errorMessage, tenantPath, workspacePath } from "../../api/client";
import type { AiPolicy, ConnectorType, GenerateResult, ProviderConfig, ProviderHealth } from "../../api/types";
import { useSubmitKey } from "../../api/useSubmitKey";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Dialog } from "../../components/Dialog";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, EmptyState, ErrorState, Notice, SelectField, Skeleton, TextArea, TextField } from "../../components/ui";
import { useTenancy } from "../../tenancy/TenancyProvider";

export const CLASSIFICATIONS = ["public", "internal", "confidential", "restricted"];
const CONNECTORS: { value: ConnectorType; label: string }[] = [
  { value: "ollama", label: "Ollama (local)" },
  { value: "openai_compatible", label: "OpenAI-compatible" },
  { value: "anthropic", label: "Anthropic" },
  { value: "fake", label: "Fake (testing only)" },
];
const BILLING = [
  { value: "local_no_incremental_cost", label: "Local — no incremental cost" },
  { value: "prepaid_allowance", label: "Prepaid allowance (verified remaining balance)" },
  { value: "pay_as_you_go", label: "Pay as you go (may incur charges)" },
  { value: "unknown", label: "Unknown (blocked in zero-cost mode)" },
];
export const CREDENTIAL_REF = /^env:AURA_AI_KEY_[A-Z0-9_]+$/;

export function AiSettings() {
  const { active, isAdmin } = useTenancy();
  if (!isAdmin) {
    return <Card title="AI providers and policy"><Notice tone="info">Only organization owners and admins can manage AI providers and policy.</Notice></Card>;
  }
  const tenantId = active!.tenant_id;
  return (
    <>
      <PolicyCard tenantId={tenantId} />
      <ProvidersCard tenantId={tenantId} />
      <GenerateCard tenantId={tenantId} workspaceId={active!.workspace_id} />
    </>
  );
}

function PolicyCard({ tenantId }: { tenantId: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const query = useQuery({ queryKey: ["ai-policy", tenantId], queryFn: ({ signal }) => api<AiPolicy>("GET", tenantPath(tenantId, "/ai-policy"), { signal }) });
  const save = useMutation({
    mutationFn: (p: AiPolicy) => api<AiPolicy>("PUT", tenantPath(tenantId, "/ai-policy"), {
      body: { zero_cost_mode: p.zero_cost_mode, allowed_classifications: p.allowed_classifications, redact_emails: p.redact_emails ?? false, expected_version: p.version },
      idempotencyKey: crypto.randomUUID(),
    }),
    onSuccess: (data) => { qc.setQueryData(["ai-policy", tenantId], data); void qc.invalidateQueries({ queryKey: ["ai-policy", tenantId] }); toast.success("AI policy saved."); },
    onError: (e) => { toast.error(errorMessage(e)); void qc.invalidateQueries({ queryKey: ["ai-policy", tenantId] }); },
  });
  const policy = query.data;
  const toggleClass = (c: string) => {
    if (!policy) return;
    const next = policy.allowed_classifications.includes(c) ? policy.allowed_classifications.filter((x) => x !== c) : [...policy.allowed_classifications, c];
    save.mutate({ ...policy, allowed_classifications: next });
  };
  return (
    <Card title="AI policy">
      {query.isPending ? <Skeleton label="Loading AI policy" /> : query.isError ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : (
        <div className="form">
          <label className="switch-row">
            <input type="checkbox" role="switch" checked={policy!.zero_cost_mode} disabled={save.isPending} onChange={(e) => save.mutate({ ...policy!, zero_cost_mode: e.target.checked })} />
            <span><strong>Strict zero-additional-cost mode</strong>
              <span className="hint block">When on, AI requests are only routed to providers marked zero cost, such as local models or free allowances. If a provider&apos;s allowance or billing state is unknown, the request is refused rather than risking a charge.</span></span>
          </label>
          <fieldset>
            <legend>Data classifications allowed to reach AI providers</legend>
            <p className="hint">Content in unchecked classes is never sent to any provider.</p>
            <div className="checks">
              {CLASSIFICATIONS.map((c) => (
                <label key={c} className="check"><input type="checkbox" checked={policy!.allowed_classifications.includes(c)} disabled={save.isPending} onChange={() => toggleClass(c)} /> {c}</label>
              ))}
            </div>
          </fieldset>
        </div>
      )}
    </Card>
  );
}

function ProvidersCard({ tenantId }: { tenantId: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const key = ["ai-providers", tenantId];
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => api<ProviderConfig[]>("GET", tenantPath(tenantId, "/ai/providers"), { signal }) });
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<ProviderConfig | null>(null);
  const [health, setHealth] = useState<Record<string, { pending?: boolean; result?: ProviderHealth; error?: string }>>({});
  const refresh = () => void qc.invalidateQueries({ queryKey: key });

  const toggle = useMutation({
    mutationFn: (p: ProviderConfig) => api("PUT", tenantPath(tenantId, `/ai/providers/${p.id}`), {
      body: {
        display_name: p.display_name, base_url: p.base_url, billing_mode: p.billing_mode, locality: p.locality,
        allowed_classifications: p.allowed_classifications, models: p.models ?? [], allowance_remaining: p.allowance_remaining ?? null,
        enabled: !p.enabled, expected_version: p.version,
      },
      idempotencyKey: crypto.randomUUID(),
    }),
    onSuccess: refresh,
    onError: (e) => { toast.error(errorMessage(e)); refresh(); },
  });
  const remove = useMutation({
    mutationFn: (p: ProviderConfig) => api("DELETE", tenantPath(tenantId, `/ai/providers/${p.id}`), { idempotencyKey: crypto.randomUUID() }),
    onSuccess: () => { toast.success("Provider removed."); setDeleting(null); refresh(); },
  });
  const check = async (p: ProviderConfig) => {
    setHealth((h) => ({ ...h, [p.id]: { pending: true } }));
    try {
      const result = await api<ProviderHealth>("POST", tenantPath(tenantId, `/ai/providers/${p.id}/health`), { idempotencyKey: crypto.randomUUID() });
      setHealth((h) => ({ ...h, [p.id]: { result } }));
    } catch (e) {
      setHealth((h) => ({ ...h, [p.id]: { error: errorMessage(e) } }));
    }
  };

  return (
    <Card title="AI providers" actions={<Button variant="primary" onClick={() => setAdding(true)}>Add provider</Button>}>
      <p className="muted">Connect providers by reference to a server-side environment variable. Secrets are never entered in or stored by this console.</p>
      {query.isPending ? <Skeleton label="Loading providers" /> : query.isError ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : query.data.length === 0 ? (
        <EmptyState title="No AI providers configured">Add a provider before AI generation can run. With none configured, AI requests are refused.</EmptyState>
      ) : (
        <ul className="provider-list">
          {query.data.map((p) => {
            const h = health[p.id];
            return (
              <li key={p.id} className="provider">
                <div className="provider-main">
                  <strong>{p.display_name}</strong>
                  <span className="muted small">{p.connector_type}{p.base_url ? ` - ${p.base_url}` : ""}</span>
                  <span className="muted small">Credential: {p.credential_configured ? "configured" : "none"} - Billing: {p.billing_mode}</span>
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
                  </div>
                </div>
                <div className="row-actions">
                  <Button onClick={() => void check(p)} disabled={h?.pending}>Health check</Button>
                  <Button onClick={() => toggle.mutate(p)} disabled={toggle.isPending}>{p.enabled ? "Disable" : "Enable"}</Button>
                  <Button variant="danger" onClick={() => setDeleting(p)}>Remove</Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <AddProvider open={adding} tenantId={tenantId} onClose={() => setAdding(false)} onDone={refresh} />
      <ConfirmDialog open={!!deleting} title="Remove provider?" confirmLabel="Remove" danger busy={remove.isPending} error={remove.error} onConfirm={() => deleting && remove.mutate(deleting)} onClose={() => { remove.reset(); setDeleting(null); }}>
        {deleting?.display_name} will no longer be used for routing.
      </ConfirmDialog>
    </Card>
  );
}

function AddProvider({ open, tenantId, onClose, onDone }: { open: boolean; tenantId: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const key = useSubmitKey();
  const [type, setType] = useState<ConnectorType>("ollama");
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [cred, setCred] = useState("");
  const [billing, setBilling] = useState("local_no_incremental_cost");
  const credError = cred && !CREDENTIAL_REF.test(cred) ? "Use a reference like env:AURA_AI_KEY_OPENAI. Never paste a secret here." : null;
  const needsCred = type === "openai_compatible" || type === "anthropic";
  const create = useMutation({
    mutationFn: () => {
      const body = { connector_type: type, display_name: name.trim(), base_url: baseUrl.trim() || null, credential_ref: cred.trim() || null, billing_mode: billing, enabled: true };
      return api<ProviderConfig>("POST", tenantPath(tenantId, "/ai/providers"), { body, idempotencyKey: key.get(body) });
    },
    onSuccess: () => { key.reset(); toast.success("Provider added."); setName(""); setBaseUrl(""); setCred(""); onDone(); onClose(); },
  });
  return (
    <Dialog open={open} title="Add AI provider" onClose={() => { create.reset(); onClose(); }}>
      <form className="form" onSubmit={(e: FormEvent) => { e.preventDefault(); if (!credError) create.mutate(); }}>
        <SelectField label="Connector" value={type} onChange={(e) => setType(e.target.value as ConnectorType)}>{CONNECTORS.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}</SelectField>
        <TextField label="Display name" required value={name} onChange={(e) => setName(e.target.value)} />
        <TextField label="Base URL" type="url" placeholder="http://localhost:11434" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} hint="Leave blank to use the connector default." />
        <TextField label="Credential reference" required={needsCred} placeholder="env:AURA_AI_KEY_PROVIDER" value={cred} error={credError} onChange={(e) => setCred(e.target.value)} hint="Name of a server-side environment variable. Not the secret itself." />
        <SelectField label="Billing mode" value={billing} onChange={(e) => setBilling(e.target.value)}>{BILLING.map((b) => <option key={b.value} value={b.value}>{b.label}</option>)}</SelectField>
        {create.isError && <Notice tone="danger">{errorMessage(create.error)}</Notice>}
        <div className="dialog-foot inline"><Button onClick={onClose}>Cancel</Button><Button type="submit" variant="primary" busy={create.isPending}>Add provider</Button></div>
      </form>
    </Dialog>
  );
}

function GenerateCard({ tenantId, workspaceId }: { tenantId: string; workspaceId: string }) {
  const key = useSubmitKey();
  const [prompt, setPrompt] = useState("");
  const [classification, setClassification] = useState("public");
  const [maxTokens, setMaxTokens] = useState(256);
  const gen = useMutation({
    mutationFn: () => {
      const body = { agent_key: "console-test", task_class: "general", messages: [{ role: "user", content: prompt }], data_classification: classification, max_output_tokens: maxTokens };
      return api<GenerateResult>("POST", workspacePath(tenantId, workspaceId, "/ai/generate"), { body, idempotencyKey: key.get(body) });
    },
    onSuccess: () => key.reset(),
  });
  return (
    <Card title="Test prompt">
      <p className="muted">Sends one prompt through the policy-controlled AI gateway. Use it to verify routing; nothing is published.</p>
      <form className="form" onSubmit={(e) => { e.preventDefault(); gen.mutate(); }}>
        <TextArea label="Prompt" required rows={3} value={prompt} onChange={(e) => { setPrompt(e.target.value); key.reset(); }} />
        <div className="grid-2">
          <SelectField label="Data classification" value={classification} onChange={(e) => setClassification(e.target.value)}>{CLASSIFICATIONS.map((c) => <option key={c}>{c}</option>)}</SelectField>
          <TextField label="Max output tokens" type="number" min={1} max={4096} value={maxTokens} onChange={(e) => setMaxTokens(Math.max(1, Number(e.target.value) || 1))} />
        </div>
        <div><Button type="submit" variant="primary" busy={gen.isPending} disabled={!prompt.trim()}>Run test</Button></div>
      </form>
      <div aria-live="polite">
        {gen.isError && <Notice tone="danger">{errorMessage(gen.error)}</Notice>}
        {gen.data && (
          <div className="result">
            <h3>Response</h3>
            {gen.data.outcome !== "succeeded" && <Notice tone="warning">The gateway reported this request as {gen.data.outcome}.</Notice>}
            <pre className="output">{gen.data.text ?? "(no text returned)"}</pre>
            <p className="muted small">Provider: {gen.data.connector_type ?? "none"} - Model: {gen.data.model ?? "none"}</p>
            <details><summary>Usage and route explanation</summary>
              <pre className="output">{JSON.stringify({ usage: gen.data.usage, route: gen.data.route }, null, 2)}</pre>
            </details>
          </div>
        )}
      </div>
    </Card>
  );
}
