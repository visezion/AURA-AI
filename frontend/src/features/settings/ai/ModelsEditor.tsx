import { Button } from "../../../components/ui";
import type { Capability, ModelSpec } from "./aiApi";

const CHAT: Capability[] = ["text", "streaming"];

function hasCap(m: ModelSpec, c: Capability) {
  return m.capabilities.includes(c);
}

function withCaps(m: ModelSpec, flags: { json: boolean; tools: boolean; embeddings: boolean }): ModelSpec {
  const caps: Capability[] = flags.embeddings ? ["embeddings"] : [...CHAT, ...(flags.json ? (["json_output"] as Capability[]) : []), ...(flags.tools ? (["tools"] as Capability[]) : [])];
  return { ...m, capabilities: caps };
}

function num(value: string): number | null {
  const n = Number(value);
  return value.trim() !== "" && Number.isFinite(n) && n >= 0 ? n : null;
}

/** Editable model list: ids, limits, capabilities and optional prices (needed for spend caps). */
export function ModelsEditor({ models, onChange, editable = true }: { models: ModelSpec[]; onChange: (next: ModelSpec[]) => void; editable?: boolean }) {
  const update = (index: number, patch: Partial<ModelSpec>) => onChange(models.map((m, i) => (i === index ? { ...m, ...patch } : m)));
  const flags = (m: ModelSpec) => ({ json: hasCap(m, "json_output"), tools: hasCap(m, "tools"), embeddings: hasCap(m, "embeddings") });
  return (
    <div>
      {models.length === 0 ? (
        <p className="muted small">No models yet. {editable ? "Discover them from the provider or add one by name." : ""}</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table className="model-table">
            <thead>
              <tr>
                <th scope="col">Model id</th><th scope="col">Context</th><th scope="col">Max output</th>
                <th scope="col">$ in / Mtok</th><th scope="col">$ out / Mtok</th><th scope="col">Abilities</th><th scope="col"><span className="sr-only">Remove</span></th>
              </tr>
            </thead>
            <tbody>
              {models.map((m, i) => {
                const f = flags(m);
                return (
                  <tr key={`${m.id}-${i}`}>
                    <td><input type="text" aria-label={`Model id ${i + 1}`} value={m.id} disabled={!editable} onChange={(e) => update(i, { id: e.target.value })} /></td>
                    <td><input className="num" type="number" min={1} aria-label={`Context tokens for ${m.id}`} value={m.context_tokens} onChange={(e) => update(i, { context_tokens: Math.max(1, Math.floor(num(e.target.value) ?? 1)) })} /></td>
                    <td><input className="num" type="number" min={1} aria-label={`Max output tokens for ${m.id}`} value={m.max_output_tokens ?? ""} onChange={(e) => { const n = num(e.target.value); update(i, { max_output_tokens: n && n >= 1 ? Math.floor(n) : null }); }} /></td>
                    <td><input className="num" type="number" min={0} step="any" aria-label={`Input price per million tokens for ${m.id}`} value={m.input_cost_per_mtok_usd ?? ""} onChange={(e) => update(i, { input_cost_per_mtok_usd: num(e.target.value) })} /></td>
                    <td><input className="num" type="number" min={0} step="any" aria-label={`Output price per million tokens for ${m.id}`} value={m.output_cost_per_mtok_usd ?? ""} onChange={(e) => update(i, { output_cost_per_mtok_usd: num(e.target.value) })} /></td>
                    <td>
                      <label className="check"><input type="checkbox" checked={f.json} disabled={f.embeddings} onChange={(e) => update(i, withCaps(m, { ...f, json: e.target.checked }))} /> JSON</label>{" "}
                      <label className="check"><input type="checkbox" checked={f.tools} disabled={f.embeddings} onChange={(e) => update(i, withCaps(m, { ...f, tools: e.target.checked }))} /> tools</label>{" "}
                      <label className="check"><input type="checkbox" checked={f.embeddings} onChange={(e) => update(i, withCaps(m, { json: false, tools: false, embeddings: e.target.checked }))} /> embeddings</label>
                    </td>
                    <td><Button variant="ghost" aria-label={`Remove ${m.id}`} onClick={() => onChange(models.filter((_, j) => j !== i))}>Remove</Button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <div style={{ marginTop: "0.5rem" }}>
        <Button onClick={() => onChange([...models, { id: "", context_tokens: 8192, max_output_tokens: 2048, capabilities: ["text", "streaming", "json_output"], input_cost_per_mtok_usd: null, output_cost_per_mtok_usd: null }])}>Add model by name</Button>
      </div>
    </div>
  );
}

/** Rows to submit: drop blank ids and duplicates, keep the first. */
export function cleanModels(models: ModelSpec[]): ModelSpec[] {
  const seen = new Set<string>();
  return models
    .map((m) => ({ ...m, id: m.id.trim() }))
    .filter((m) => m.id && !seen.has(m.id) && (seen.add(m.id), true));
}
