import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { api, errorMessage, workspacePath } from "../../api/client";
import type { GenerateResult } from "../../api/types";
import { useSubmitKey } from "../../api/useSubmitKey";
import { Tabs } from "../../components/Tabs";
import { Button, Card, Notice, SelectField, TextArea, TextField } from "../../components/ui";
import { useTenancy } from "../../tenancy/TenancyProvider";
import "./ai/ai.css";
import { BrainsTab } from "./ai/BrainsTab";
import { CLASSIFICATIONS, PolicyTab } from "./ai/PolicyTab";
import { ProvidersTab } from "./ai/ProvidersTab";

export { CLASSIFICATIONS };

type AiTab = "providers" | "brains" | "cost" | "test";
const TABS: { key: AiTab; label: string }[] = [
  { key: "providers", label: "Providers" },
  { key: "brains", label: "Brains" },
  { key: "cost", label: "Cost policy" },
  { key: "test", label: "Test prompt" },
];

export function AiSettings() {
  const { active, isAdmin } = useTenancy();
  const [tab, setTab] = useState<AiTab>("providers");
  if (!isAdmin) {
    return <Card title="AI providers and policy"><Notice tone="info">Only organization owners and admins can manage AI providers and policy.</Notice></Card>;
  }
  const tenantId = active!.tenant_id;
  return (
    <Tabs tabs={TABS} value={tab} onChange={setTab} label="AI settings" idPrefix="ai-tab">
      {tab === "providers" && <ProvidersTab tenantId={tenantId} />}
      {tab === "brains" && <BrainsTab tenantId={tenantId} />}
      {tab === "cost" && <PolicyTab tenantId={tenantId} />}
      {tab === "test" && <GenerateCard tenantId={tenantId} workspaceId={active!.workspace_id} />}
    </Tabs>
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
