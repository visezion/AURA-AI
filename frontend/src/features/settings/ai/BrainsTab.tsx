import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { api, tenantPath } from "../../../api/client";
import type { AiPolicy, ProviderConfig } from "../../../api/types";
import { useToast } from "../../../components/Toast";
import { Badge, Button, Card, EmptyState, ErrorState, Notice, Skeleton } from "../../../components/ui";
import { aiErrorMessage, modelOptionValue, parseModelOption, type AgentEntry, type AgentTarget } from "./aiApi";
import { providersKey } from "./ProvidersTab";

const MAX_FALLBACKS = 3;

type Option = { value: string; label: string; disabledReason: string | null; billing: string };

/** One selectable "provider / model" per model (or per provider when it lists no models). */
function buildOptions(providers: ProviderConfig[], required: string[]): Option[] {
  const out: Option[] = [];
  for (const p of providers) {
    const models = p.models.length ? p.models : [null];
    for (const m of models) {
      let reason: string | null = null;
      if (!p.enabled) reason = "provider disabled";
      else if (m) {
        const missing = required.filter((c) => c !== "text" && !m.capabilities.includes(c));
        if (missing.length) reason = `lacks ${missing.join(", ")}`;
      }
      out.push({ value: modelOptionValue(p.id, m?.id ?? null), label: `${p.display_name} / ${m?.id ?? "any model"}`, disabledReason: reason, billing: p.billing_mode });
    }
  }
  return out;
}

function targetValue(t: AgentTarget | null | undefined): string {
  return t ? modelOptionValue(t.provider_config_id, t.model) : "";
}

export function BrainsTab({ tenantId }: { tenantId: string }) {
  const agents = useQuery({ queryKey: ["ai-agents", tenantId], queryFn: ({ signal }) => api<AgentEntry[]>("GET", tenantPath(tenantId, "/ai/agents"), { signal }) });
  const providers = useQuery({ queryKey: providersKey(tenantId), queryFn: ({ signal }) => api<ProviderConfig[]>("GET", tenantPath(tenantId, "/ai/providers"), { signal }) });
  const policy = useQuery({ queryKey: ["ai-policy", tenantId], queryFn: ({ signal }) => api<AiPolicy>("GET", tenantPath(tenantId, "/ai-policy"), { signal }) });

  if (agents.isPending || providers.isPending) return <Card title="Brains"><Skeleton label="Loading agents" /></Card>;
  if (agents.isError) return <Card title="Brains"><ErrorState error={agents.error} onRetry={() => void agents.refetch()} /></Card>;
  if (providers.isError) return <Card title="Brains"><ErrorState error={providers.error} onRetry={() => void providers.refetch()} /></Card>;
  return (
    <Card title="Which brain does each agent use?">
      <p className="muted">
        Choose a primary AI and up to {MAX_FALLBACKS} fallbacks for each agent, or leave it on <strong>Automatic</strong> so AURA picks the best allowed provider for every request.
        Your cost policy, data rules and provider health are always enforced: an assignment can narrow and order the choices but never bypass a safety gate.
      </p>
      {providers.data.length === 0 ? (
        <EmptyState title="Connect an AI provider first">Add Claude, OpenAI or another provider in the Providers tab, then come back to assign it.</EmptyState>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table className="brain-table">
            <thead><tr><th scope="col">Agent</th><th scope="col">Primary brain</th><th scope="col">Fallbacks (in order)</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {agents.data.map((a) => <AgentRow key={`${a.agent_key}-${a.assignment?.version ?? 0}`} tenantId={tenantId} agent={a} providers={providers.data} zeroCost={policy.data?.zero_cost_mode ?? true} />)}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function AgentRow({ tenantId, agent, providers, zeroCost }: { tenantId: string; agent: AgentEntry; providers: ProviderConfig[]; zeroCost: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [primary, setPrimary] = useState(targetValue(agent.assignment));
  const [fallbacks, setFallbacks] = useState<string[]>(agent.assignment?.fallbacks.map(targetValue) ?? []);
  useEffect(() => { setPrimary(targetValue(agent.assignment)); setFallbacks(agent.assignment?.fallbacks.map(targetValue) ?? []); }, [agent.assignment]);
  const options = useMemo(() => buildOptions(providers, agent.required_capabilities), [providers, agent.required_capabilities]);
  const byValue = useMemo(() => new Map(options.map((o) => [o.value, o])), [options]);
  const dirty = primary !== targetValue(agent.assignment) || JSON.stringify(fallbacks) !== JSON.stringify(agent.assignment?.fallbacks.map(targetValue) ?? []);
  const refresh = () => void qc.invalidateQueries({ queryKey: ["ai-agents", tenantId] });

  const save = useMutation({
    mutationFn: () => {
      const main = parseModelOption(primary)!;
      const body = { provider_config_id: main.provider_config_id, model: main.model, fallbacks: fallbacks.map(parseModelOption).filter((t): t is AgentTarget => t !== null), expected_version: agent.assignment?.version ?? 0 };
      return api("PUT", tenantPath(tenantId, `/ai/agent-routes/${agent.agent_key}`), { body, idempotencyKey: crypto.randomUUID() });
    },
    onSuccess: () => { toast.success(`${agent.display_name} assignment saved.`); refresh(); },
    onError: (e) => { toast.error(aiErrorMessage(e)); refresh(); },
  });
  const clear = useMutation({
    mutationFn: () => api("DELETE", tenantPath(tenantId, `/ai/agent-routes/${agent.agent_key}`), { idempotencyKey: crypto.randomUUID() }),
    onSuccess: () => { toast.success(`${agent.display_name} now uses automatic routing.`); setPrimary(""); setFallbacks([]); refresh(); },
    onError: (e) => { toast.error(aiErrorMessage(e)); refresh(); },
  });

  const chosen = [primary, ...fallbacks].filter(Boolean).map((v) => byValue.get(v)).filter((o): o is Option => !!o);
  const blocked = zeroCost && chosen.filter((o) => o.billing === "pay_as_you_go" || o.billing === "unknown");
  const select = (value: string, onChange: (v: string) => void, label: string, withAutomatic: boolean) => (
    <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      {withAutomatic ? <option value="">Automatic (best allowed provider)</option> : <option value="">Choose a brain...</option>}
      {options.map((o) => <option key={o.value} value={o.value} disabled={!!o.disabledReason && o.value !== value}>{o.label}{o.disabledReason ? ` (${o.disabledReason})` : ""}</option>)}
    </select>
  );

  return (
    <tr>
      <th scope="row">
        <div>{agent.display_name}</div>
        <div className="muted small">{agent.purpose}</div>
        <div className="muted small">Needs: {agent.required_capabilities.join(", ")}</div>
      </th>
      <td>
        {select(primary, (v) => { setPrimary(v); if (!v) setFallbacks([]); }, `Primary brain for ${agent.display_name}`, true)}
        {!primary && <div className="hint">Automatic: AURA scores every allowed provider.</div>}
        {blocked && blocked.length > 0 && <div><Badge tone="warning">paid provider blocked by zero-cost mode</Badge></div>}
      </td>
      <td>
        <div className="brain-fallbacks">
          {fallbacks.map((f, i) => (
            <div className="line" key={i}>
              <span className="muted small">{i + 1}.</span>
              {select(f, (v) => setFallbacks(fallbacks.map((x, j) => (j === i ? v : x))), `Fallback ${i + 1} for ${agent.display_name}`, false)}
              <Button variant="ghost" aria-label={`Remove fallback ${i + 1} for ${agent.display_name}`} onClick={() => setFallbacks(fallbacks.filter((_, j) => j !== i))}>Remove</Button>
            </div>
          ))}
          {primary && fallbacks.length < MAX_FALLBACKS && <div><Button onClick={() => setFallbacks([...fallbacks, ""])}>Add fallback</Button></div>}
        </div>
      </td>
      <td>
        <div className="row-actions">
          <Button variant="primary" busy={save.isPending} disabled={!dirty || !primary || fallbacks.some((f) => !f)} onClick={() => save.mutate()}>Save</Button>
          {agent.assignment && <Button busy={clear.isPending} onClick={() => clear.mutate()}>Use automatic</Button>}
        </div>
        {save.isError && <Notice tone="danger">{aiErrorMessage(save.error)}</Notice>}
      </td>
    </tr>
  );
}
