import { useMutation, useQuery } from "@tanstack/react-query";
import { useMemo, useState, type FormEvent } from "react";
import { api, tenantPath } from "../../../api/client";
import type { AiPolicy } from "../../../api/types";
import { useSubmitKey } from "../../../api/useSubmitKey";
import { Dialog } from "../../../components/Dialog";
import { useToast } from "../../../components/Toast";
import { Badge, Button, Notice, SelectField, TextField } from "../../../components/ui";
import {
  aiErrorMessage, BILLING_LABELS, fillUrlTemplate, toModelSpec,
  type BillingMode, type CatalogPreset, type ModelSpec, type ProbeResult, type ProviderCatalog, type ProviderCreateInput,
} from "./aiApi";
import { cleanModels, ModelsEditor } from "./ModelsEditor";

const GROUPS: { category: CatalogPreset["category"]; title: string }[] = [
  { category: "cloud", title: "Cloud AI providers" },
  { category: "local", title: "Run on your own hardware" },
  { category: "custom", title: "Anything else" },
];

export function AddProviderDialog({ tenantId, catalog, onClose, onDone }: { tenantId: string; catalog: ProviderCatalog; onClose: () => void; onDone: () => void }) {
  const [preset, setPreset] = useState<CatalogPreset | null>(null);
  return (
    <Dialog open title={preset ? `Add ${preset.display_name}` : "Add an AI brain"} onClose={onClose}>
      {preset === null ? (
        <PresetGallery catalog={catalog} onPick={setPreset} />
      ) : (
        <ConfigureProvider tenantId={tenantId} preset={preset} onBack={() => setPreset(null)} onClose={onClose} onDone={onDone} />
      )}
    </Dialog>
  );
}

function PresetGallery({ catalog, onPick }: { catalog: ProviderCatalog; onPick: (p: CatalogPreset) => void }) {
  return (
    <div className="ai-dialog-body">
      <p className="muted">Pick the AI you want to connect. You will paste a key, test it, and save. Keys are stored encrypted and are never shown again.</p>
      {GROUPS.map((g) => {
        const items = catalog.presets.filter((p) => p.category === g.category);
        if (items.length === 0) return null;
        return (
          <section key={g.category} className="preset-group" aria-label={g.title}>
            <h3>{g.title}</h3>
            <div className="preset-grid">
              {items.map((p) => (
                <button key={p.key} type="button" className="preset-card" disabled={!p.available} onClick={() => onPick(p)}>
                  <strong>{p.display_name}</strong>
                  <span className="muted small">{p.description}</span>
                  <span className="preset-tags">
                    {p.billing_mode === "local_no_incremental_cost" ? <Badge tone="success">no per-token cost</Badge> : <Badge tone="warning">paid API</Badge>}
                    {!p.verified && <Badge tone="info">unverified preset</Badge>}
                    {!p.available && <Badge tone="neutral">unavailable here</Badge>}
                  </span>
                  {!p.available && p.unavailable_reason && <span className="hint">{p.unavailable_reason}</span>}
                </button>
              ))}
            </div>
          </section>
        );
      })}
      <p className="hint">Catalog version {catalog.version}. Model names and limits are suggestions; use Discover models for the provider&apos;s current list.</p>
    </div>
  );
}

function ConfigureProvider({ tenantId, preset, onBack, onClose, onDone }: { tenantId: string; preset: CatalogPreset; onBack: () => void; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const submitKey = useSubmitKey();
  const policy = useQuery({ queryKey: ["ai-policy", tenantId], queryFn: ({ signal }) => api<AiPolicy>("GET", tenantPath(tenantId, "/ai-policy"), { signal }) });
  const [name, setName] = useState(preset.display_name);
  const [urlValues, setUrlValues] = useState<Record<string, string>>({});
  const [baseUrl, setBaseUrl] = useState(preset.base_url);
  const [apiKey, setApiKey] = useState("");
  const [billing, setBilling] = useState<BillingMode>(preset.billing_mode);
  const [locality, setLocality] = useState(preset.locality);
  const [apiVersion, setApiVersion] = useState(preset.settings.api_version ?? "");
  const [allowance, setAllowance] = useState("");
  const [models, setModels] = useState<ModelSpec[]>(() => preset.models.map(toModelSpec));
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [probe, setProbe] = useState<ProbeResult | null>(null);

  const resolvedUrl = preset.base_url_template ? fillUrlTemplate(preset.base_url_template, urlValues) : baseUrl.trim();
  const settings = useMemo(() => ({ ...preset.settings, ...(apiVersion.trim() ? { api_version: apiVersion.trim() } : {}) }), [preset.settings, apiVersion]);
  const isAzure = preset.settings.url_style === "azure_deployments";
  const needsKey = preset.requires_api_key;
  const ready = !!name.trim() && !!resolvedUrl && (!needsKey || apiKey.trim().length > 0) && (!isAzure || !!apiVersion.trim());
  const strictBlocks = policy.data?.zero_cost_mode === true && billing !== "local_no_incremental_cost" && billing !== "prepaid_allowance";

  const probeBody = () => ({
    connector_type: preset.connector_type, display_name: name.trim() || preset.display_name, base_url: resolvedUrl,
    api_key: apiKey.trim() || null, preset_key: preset.key, settings, billing_mode: billing, locality,
  });
  const test = useMutation({
    mutationFn: () => api<ProbeResult>("POST", tenantPath(tenantId, "/ai/providers/probe"), { body: probeBody(), idempotencyKey: crypto.randomUUID() }),
    onSuccess: (r) => { setProbe(r); setPicked(new Set()); },
  });
  const create = useMutation({
    mutationFn: () => {
      const body: ProviderCreateInput & { allowance_remaining?: number } = {
        ...probeBody(), credential_ref: null, models: cleanModels(models), enabled: true,
        ...(billing === "prepaid_allowance" && allowance.trim() ? { allowance_remaining: Number(allowance) } : {}),
      };
      return api("POST", tenantPath(tenantId, "/ai/providers"), { body, idempotencyKey: submitKey.get(body) });
    },
    onSuccess: () => { submitKey.reset(); setApiKey(""); toast.success(`${name.trim()} added. Assign it to agents in the Brains tab.`); onDone(); onClose(); },
  });

  const addPicked = () => {
    if (!probe) return;
    const have = new Set(models.map((m) => m.id));
    const add = probe.models.filter((d) => picked.has(d.model.id) && !have.has(d.model.id)).map((d) => d.model);
    setModels([...models, ...add]);
    setPicked(new Set());
  };
  const togglePick = (id: string) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  return (
    <form className="ai-dialog-body" onSubmit={(e: FormEvent) => { e.preventDefault(); if (ready) create.mutate(); }}>
      {!preset.verified && <Notice tone="warning">This preset follows the provider&apos;s documentation but has not been verified against the live service by the AURA maintainers. Use Test connection and review the models before relying on it.{preset.notes ? ` ${preset.notes}` : ""}</Notice>}
      {preset.verified && preset.notes && <Notice tone="info">{preset.notes}</Notice>}
      <TextField label="Display name" required value={name} onChange={(e) => setName(e.target.value)} />
      {preset.base_url_template ? (
        <>
          {preset.url_params.map((p) => (
            <TextField key={p.key} label={p.label} required placeholder={p.placeholder} value={urlValues[p.key] ?? ""} onChange={(e) => setUrlValues({ ...urlValues, [p.key]: e.target.value })} hint={resolvedUrl ? `Base URL: ${resolvedUrl}` : undefined} />
          ))}
        </>
      ) : (
        <TextField label="Base URL" type="url" required value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} hint={preset.category === "cloud" ? "Prefilled for this provider. Change it only for a proxy or regional endpoint." : "Where the server listens. Inside Docker use the service name instead of localhost."} />
      )}
      {isAzure && <TextField label="API version" required value={apiVersion} onChange={(e) => setApiVersion(e.target.value)} hint="Azure OpenAI api-version, for example 2024-10-21. Each model below is a deployment name." />}
      {preset.auth_style !== "none" && (
        <TextField
          label={needsKey ? "API key" : "API key (optional)"}
          type="password" autoComplete="off" spellCheck={false} required={needsKey} value={apiKey}
          placeholder={preset.key_hint || undefined}
          onChange={(e) => { setApiKey(e.target.value); setProbe(null); }}
          hint="Stored encrypted for your organization. It is sent to the provider only to make requests and can never be viewed again; you can rotate it later."
        />
      )}
      {preset.billing_configurable && (
        <SelectField label="How is this provider billed?" value={billing} onChange={(e) => setBilling(e.target.value as BillingMode)}>
          {(Object.keys(BILLING_LABELS) as BillingMode[]).filter((b) => b !== "local_no_incremental_cost" || locality === "local").map((b) => <option key={b} value={b}>{BILLING_LABELS[b]}</option>)}
        </SelectField>
      )}
      {preset.locality_configurable && (
        <SelectField label="Where does it run?" value={locality} onChange={(e) => { const l = e.target.value as "local" | "remote"; setLocality(l); if (l === "remote" && billing === "local_no_incremental_cost") setBilling("unknown"); }}>
          <option value="remote">Remote service (data leaves your network)</option>
          <option value="local">Local / self-hosted (restricted data allowed)</option>
        </SelectField>
      )}
      {billing === "prepaid_allowance" && <TextField label="Remaining prepaid balance (USD)" type="number" min={0} step="any" value={allowance} onChange={(e) => setAllowance(e.target.value)} hint="Needed for zero-cost mode to treat this as free. Keep it current." />}
      {strictBlocks && <Notice tone="warning">Strict zero-cost mode is on, so this paid provider will be saved but not used until you allow paid providers under Cost policy.</Notice>}

      <div className="test-result">
        <Button onClick={() => test.mutate()} busy={test.isPending} disabled={!ready}>Test connection</Button>
        <span aria-live="polite">
          {probe && <Badge tone={probe.healthy ? "success" : "danger"}>{probe.healthy ? `Connected (${probe.latency_ms} ms)` : "Could not connect"}</Badge>}
          {probe && !probe.healthy && <span className="field-error"> {probe.detail}</span>}
          {test.isError && <span className="field-error">{aiErrorMessage(test.error)}</span>}
        </span>
      </div>

      {probe?.healthy && preset.supports_discovery && (
        <fieldset>
          <legend>Discover models</legend>
          {probe.discovery === "ok" ? (
            <>
              <p className="hint">{probe.models.length} models found. Tick the ones you want to use; limits marked with * are unknown and should be checked.</p>
              <div className="checks" style={{ maxHeight: "11rem", overflowY: "auto" }}>
                {probe.models.map((d) => (
                  <label key={d.model.id} className="check"><input type="checkbox" checked={picked.has(d.model.id)} onChange={() => togglePick(d.model.id)} /> {d.model.id}{d.limits_known ? "" : " *"}</label>
                ))}
              </div>
              <div><Button onClick={addPicked} disabled={picked.size === 0}>Add selected models</Button></div>
            </>
          ) : (
            <p className="hint">{probe.discovery === "empty" ? "The provider returned no usable models." : `Model discovery is not available (${probe.discovery}). Use the suggested models or add one by name.`}</p>
          )}
        </fieldset>
      )}

      <fieldset>
        <legend>Models this brain can use</legend>
        <ModelsEditor models={models} onChange={setModels} />
        <p className="hint">Prices are optional unless you set a monthly spend cap; the router refuses paid models with unknown prices once a cap is set.</p>
      </fieldset>

      {create.isError && <Notice tone="danger">{aiErrorMessage(create.error)}</Notice>}
      {!probe && ready && <p className="hint">Tip: run Test connection first to confirm the key works.</p>}
      <div className="dialog-foot inline">
        <Button onClick={onBack}>Back</Button>
        <Button onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="primary" busy={create.isPending} disabled={!ready}>Save provider</Button>
      </div>
    </form>
  );
}
