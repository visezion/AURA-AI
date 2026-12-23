import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, KeyRound } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { api, errorMessage, tenantPath } from "../../../api/client";
import type { AiPolicy, ProviderConfig } from "../../../api/types";
import { CopyBox } from "../../../components/CopyButton";
import { Dialog } from "../../../components/Dialog";
import { useToast } from "../../../components/Toast";
import { Badge, Button, Card, ErrorState, Notice, SegmentedControl, Skeleton, StatusPill, TextField } from "../../../components/ui";
import { useScope, useTenancy } from "../../../tenancy/TenancyProvider";
import { useEmailSettings } from "../../email/api";
import { useChannels } from "../../publishing/api";
import { useAccessTokens, useCreateAccessToken, useRevokeAccessToken, type AccessToken, type AccessTokenCreated } from "../accessTokensApi";
import { aiErrorMessage, toModelSpec, type AgentEntry, type CatalogPreset, type ProbeResult, type ProviderCatalog } from "../ai/aiApi";
import { cleanModels } from "../ai/ModelsEditor";
import { providersKey } from "../ai/ProvidersTab";
import {
  CA_FILE, CLIENT_LABEL, NODE_CA_ENV, TRUST_COMMANDS, caUrl, claudeCodeSnippet, claudeDesktopSnippet, codexConfigSnippet, codexEnvSnippets,
  claudeCodeBridgeSnippet, claudeDesktopBridgeSnippet, codexBridgeSnippet, connectionState, isConnectionToken, isSelfHostedOrigin, mcpUrl, tokenName, tokenPlan,
  staleConnectionTokens, type Client, type OS,
} from "./snippets";

export function ConnectionsPage() {
  return (
    <>
      <p className="muted">Three ways to connect AURA to the AI and accounts you already use. Nothing here asks for your Claude or ChatGPT password.</p>
      <SubscriptionCard />
      <BrainCard />
      <AccountsCard />
    </>
  );
}

/* ---------------------------------------------------------------- (a) subscription via MCP */
function SubscriptionCard() {
  const scope = useScope();
  const toast = useToast();
  const create = useCreateAccessToken(scope);
  const revoke = useRevokeAccessToken(scope);
  const tokens = useAccessTokens(scope);
  const [result, setResult] = useState<{ client: Client; token: AccessTokenCreated } | null>(null);
  const connect = (client: Client) => {
    const plan = tokenPlan(scope.role);
    create.mutate(
      { name: tokenName(client), role: plan.role, scopes: plan.scopes, expires_in_days: 90 },
      {
        onSuccess: (token) => {
          setResult({ client, token });
          // One pending setup per app: this user's earlier tokens of the same kind that never connected are retired.
          for (const old of staleConnectionTokens(tokens.data ?? [], client, token.id)) revoke.mutate(old.id);
        },
        onError: (e) => toast.error(errorMessage(e)),
      },
    );
  };
  const busy = create.isPending ? (create.variables?.name.startsWith(CLIENT_LABEL.codex) ? "codex" : "claude") : null;
  return (
    <Card title="Use Claude or ChatGPT with your subscription">
      <p className="muted">
        Your own Claude Code, Claude Desktop (Claude Pro or Max) or Codex CLI (ChatGPT Plus or Pro) does the thinking and talks to AURA over MCP. AURA stores the drafts, and
        everything still goes through approval. AURA never sees your Claude or ChatGPT login.
      </p>
      <div className="row">
        <Button variant="primary" busy={busy === "claude"} disabled={create.isPending} onClick={() => connect("claude-code")}><KeyRound size={16} /> Connect Claude</Button>
        <Button variant="primary" busy={busy === "codex"} disabled={create.isPending} onClick={() => connect("codex")}><KeyRound size={16} /> Connect ChatGPT (Codex)</Button>
      </div>
      <p className="hint">Creates a 90-day access token that can read, research, draft and plan. It cannot approve or publish. Revoke it any time in Access tokens.</p>
      <Notice tone="info">The claude.ai and chatgpt.com web connectors cannot reach a server on a private network. Use the desktop apps or the command-line tools.</Notice>
      <ConnectionsList />
      {result && <ConnectDialog client={result.client} token={result.token.token} tokenId={result.token.id} onClose={() => setResult(null)} />}
    </Card>
  );
}

/** Live list of connections: shows whether Claude or ChatGPT has actually connected, refreshed every 10 seconds. */
function ConnectionsList() {
  const scope = useScope();
  const toast = useToast();
  const tokens = useAccessTokens(scope, 10_000);
  const revoke = useRevokeAccessToken(scope);
  const [, tick] = useState(0);
  useEffect(() => { const t = window.setInterval(() => tick((n) => n + 1), 30_000); return () => window.clearInterval(t); }, []);
  if (tokens.isPending) return <Skeleton lines={1} label="Loading connections" />;
  if (tokens.isError) return <ErrorState error={tokens.error} onRetry={() => void tokens.refetch()} />;
  const rows = tokens.data.filter((t) => isConnectionToken(t) && t.status === "active");
  return (
    <section aria-labelledby="conn-status-title" className="conn-status">
      <h3 id="conn-status-title" className="h4">Your connections</h3>
      {rows.length === 0 ? (
        <p className="muted small">Nothing connected yet. Click Connect Claude or Connect ChatGPT above.</p>
      ) : (
        <ul className="plain conn-list" aria-live="polite">
          {rows.map((t) => <ConnectionRow key={t.id} token={t} busy={revoke.isPending && revoke.variables === t.id}
            onDisconnect={() => revoke.mutate(t.id, { onSuccess: () => toast.success(`${t.name} disconnected.`), onError: (e) => toast.error(errorMessage(e)) })} />)}
        </ul>
      )}
    </section>
  );
}

function ConnectionRow({ token, busy, onDisconnect }: { token: AccessToken; busy: boolean; onDisconnect: () => void }) {
  const st = connectionState(token);
  return (
    <li className="conn-row">
      <div>
        <strong>{token.name}</strong> <StatusPill tone={st.tone}>{st.label}</StatusPill>
        <p className="small muted">{st.detail}</p>
      </div>
      {token.created_by_me && <Button busy={busy} onClick={onDisconnect} aria-label={`Disconnect ${token.name}`}>Disconnect</Button>}
    </li>
  );
}

function LiveStatus({ tokenId, clientLabel }: { tokenId: string; clientLabel: string }) {
  const scope = useScope();
  const tokens = useAccessTokens(scope, 5_000);
  const token = tokens.data?.find((t) => t.id === tokenId);
  const st = token ? connectionState(token) : null;
  return (
    <div className="conn-live" role="status" aria-live="polite">
      {st && st.state === "connected"
        ? <Notice tone="success"><strong>Connected.</strong> {st.detail}. {clientLabel} can now work in AURA.</Notice>
        : <Notice tone="info"><strong>Waiting for {clientLabel} to connect…</strong> Run the command below, then open {clientLabel}. This message turns green by itself.</Notice>}
    </div>
  );
}

function ConnectDialog({ client: initial, token, tokenId, onClose }: { client: Client; token: string; tokenId: string; onClose: () => void }) {
  const origin = window.location.origin;
  const url = mcpUrl(origin);
  const isCodex = initial === "codex";
  const [client, setClient] = useState<Client>(initial);
  const env = codexEnvSnippets(token);
  const selfHosted = isSelfHostedOrigin(origin);
  const [os, setOs] = useState<OS>(() => (/win/i.test(navigator.userAgent) ? "windows" : "unix"));
  return (
    <Dialog open title={isCodex ? "Connect ChatGPT (Codex)" : "Connect Claude"} onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
      <div className="form">
        <LiveStatus tokenId={tokenId} clientLabel={client === "codex" ? "Codex" : CLIENT_LABEL[client]} />
        <Notice tone="warning">Copy this now. The token below is shown once and cannot be viewed again. Treat it like a password.</Notice>
        {!isCodex && (
          <SegmentedControl label="Which Claude app" value={client} onChange={setClient} options={[{ value: "claude-code", label: "Claude Code" }, { value: "claude-desktop", label: "Claude Desktop" }]} />
        )}
        {selfHosted ? (
          <>
            <SegmentedControl label="Your computer" value={os} onChange={setOs} options={[{ value: "windows", label: "Windows" }, { value: "unix", label: "macOS or Linux" }]} />
            <p>
              Paste this into {os === "windows" ? "PowerShell" : "a terminal"} and press Enter. It downloads a small connector and this server&apos;s certificate into
              {os === "windows" ? <code> %USERPROFILE%\.aura</code> : <code> ~/.aura</code>}, then {client === "claude-code" ? "adds AURA to Claude Code" : client === "codex" ? "adds AURA to Codex" : "adds AURA to Claude Desktop"}. Needs Node.js 18 or newer.
            </p>
            {client === "claude-code" && <CopyBox label="Claude Code setup" value={claudeCodeBridgeSnippet(origin, token, os)} multiline />}
            {client === "claude-desktop" && <CopyBox label="Claude Desktop setup" value={claudeDesktopBridgeSnippet(origin, token, os)} multiline />}
            {client === "codex" && <CopyBox label="Codex setup" value={codexBridgeSnippet(origin, token, os)} multiline />}
            <p className="hint">
              Then {client === "claude-code" ? <>start <code>claude</code> (or type <code>/mcp</code> in a running session)</> : client === "codex" ? <>start <code>codex</code></> : "restart Claude Desktop"}. The status above turns green when it connects.
              {client === "codex" && " If an older [mcp_servers.aura] section exists in config.toml, delete it first."}
            </p>
          </>
        ) : (
          <>
            {client === "claude-code" && (
              <>
                <p>Run this once in a terminal, then type <code>/mcp</code> inside Claude Code to check it is connected.</p>
                <CopyBox label="Claude Code command" value={claudeCodeSnippet(url, token)} multiline />
              </>
            )}
            {client === "claude-desktop" && (
              <>
                <p>Needs Node.js. In Claude Desktop open Settings, Developer, Edit Config, put this in <code>claude_desktop_config.json</code> and restart the app.</p>
                <CopyBox label="Claude Desktop config" value={claudeDesktopSnippet(url, token)} multiline />
              </>
            )}
            {client === "codex" && (
              <>
                <p>1. Add this to <code>~/.codex/config.toml</code> (on Windows <code>%USERPROFILE%\.codex\config.toml</code>).</p>
                <CopyBox label="Codex config" value={codexConfigSnippet(url)} multiline />
                <p>2. Store the token in an environment variable, then open a new terminal and start <code>codex</code>.</p>
                <CopyBox label="Windows command (PowerShell)" value={env.windows} />
                <CopyBox label="macOS and Linux command" value={env.unix} />
              </>
            )}
          </>
        )}
        <CopyBox label="MCP address" value={url} />
        {!selfHosted && <LanCertificate client={client} origin={origin} />}
      </div>
    </Dialog>
  );
}

function LanCertificate({ client, origin }: { client: Client; origin: string }) {
  const codex = client === "codex";
  return (
    <details className="lan-cert">
      <summary>Running AURA on your own network (self-signed certificate)?</summary>
      <p>Self-hosted installs use their own certificate authority. Download it once, trust it on the computer that runs {CLIENT_LABEL[client]}, and tell the tool where it is.</p>
      <p><a className="btn" href={caUrl(origin)} download={CA_FILE}><Download size={14} aria-hidden="true" /> Download certificate</a> <span className="muted small">Public certificate only, no private key.</span></p>
      <CopyBox label="Trust on Windows (run as administrator)" value={TRUST_COMMANDS.windows} />
      <CopyBox label="Trust on macOS" value={TRUST_COMMANDS.macos} />
      <CopyBox label="Trust on Linux" value={TRUST_COMMANDS.linux} />
      {codex
        ? <p className="small muted">Codex uses the operating system&apos;s trusted certificates, so use the trust command above. Do not point <code>SSL_CERT_FILE</code> at this file alone: Codex would then stop trusting ChatGPT itself.</p>
        : <p className="small muted">Claude Code and mcp-remote can also use it without changing the system: <code>{NODE_CA_ENV("/path/to/" + CA_FILE)}</code></p>}
      <p className="small muted">Never turn certificate checking off: your token would be exposed on the network.</p>
    </details>
  );
}

/* ---------------------------------------------------------------- (b) own API brain */
const BRAINS: { preset: string; label: string; help: string }[] = [
  { preset: "anthropic", label: "Add Claude API key", help: "Anthropic API key" },
  { preset: "openai", label: "Add OpenAI API key", help: "OpenAI API key" },
  { preset: "ollama", label: "Use the free local model (Ollama)", help: "Runs on your AURA server at no cost" },
];

function BrainCard() {
  const { active, isAdmin } = useTenancy();
  const tenantId = active!.tenant_id;
  const [adding, setAdding] = useState<string | null>(null);
  const providers = useQuery({ queryKey: providersKey(tenantId), enabled: isAdmin, queryFn: ({ signal }) => api<ProviderConfig[]>("GET", tenantPath(tenantId, "/ai/providers"), { signal }) });
  const catalog = useQuery({ queryKey: ["ai-catalog", tenantId], enabled: isAdmin, queryFn: ({ signal }) => api<ProviderCatalog>("GET", tenantPath(tenantId, "/ai/catalog"), { signal }), staleTime: 300_000 });
  const preset = catalog.data?.presets.find((p) => p.key === adding) ?? null;
  return (
    <Card title="Give AURA its own AI brain (API key)">
      <p className="muted">AURA can also think on its own using an API key. Claude and ChatGPT <em>subscriptions</em> cannot be used this way (the providers&apos; terms forbid it), which is why the card above exists.</p>
      {!isAdmin ? <Notice tone="info">Only organization owners and admins can add AI keys.</Notice> : (
        <>
          {providers.isPending ? <Skeleton lines={1} label="Loading AI providers" /> : providers.isError ? <ErrorState error={providers.error} onRetry={() => void providers.refetch()} /> : (
            <p aria-live="polite">
              {providers.data.length === 0 ? <StatusPill tone="warning">No AI brain connected</StatusPill> : providers.data.map((p) => <span key={p.id}><StatusPill tone={p.enabled ? "success" : "neutral"}>{p.display_name}{p.enabled ? "" : " (off)"}</StatusPill>{" "}</span>)}
            </p>
          )}
          <div className="row">
            {BRAINS.map((b) => <Button key={b.preset} variant="primary" disabled={!catalog.data} onClick={() => setAdding(b.preset)}>{b.label}</Button>)}
          </div>
          <p className="hint">Keys are stored encrypted and never shown again. Fine-tune models, routing and cost limits in <Link to="/settings/ai">AI providers and policy</Link>.</p>
        </>
      )}
      {preset && <AddBrainDialog tenantId={tenantId} preset={preset} onClose={() => setAdding(null)} />}
    </Card>
  );
}

type Saved = { name: string; assigned: number; paid: boolean; zeroCost: boolean };

function AddBrainDialog({ tenantId, preset, onClose }: { tenantId: string; preset: CatalogPreset; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [apiKey, setApiKey] = useState("");
  const [saved, setSaved] = useState<Saved | null>(null);
  const needsKey = preset.requires_api_key;
  const paid = preset.billing_mode !== "local_no_incremental_cost";
  const [allowPaid, setAllowPaid] = useState(true);
  const [cap, setCap] = useState("20");

  const run = useMutation({
    mutationFn: async (): Promise<Saved> => {
      const common = {
        connector_type: preset.connector_type, display_name: preset.display_name, base_url: preset.base_url, api_key: needsKey ? apiKey.trim() : null,
        preset_key: preset.key, settings: preset.settings, billing_mode: preset.billing_mode, locality: preset.locality,
      };
      const probe = await api<ProbeResult>("POST", tenantPath(tenantId, "/ai/providers/probe"), { body: common, idempotencyKey: crypto.randomUUID() });
      if (!probe.healthy) throw new Error(probe.detail || "The provider did not accept this key.");
      // A paid brain is only used once strict zero-cost mode is off; do it here with a monthly cap.
      if (paid && allowPaid) {
        const current = await api<AiPolicy>("GET", tenantPath(tenantId, "/ai-policy"));
        const limit = Number(cap);
        if (current.zero_cost_mode || (limit > 0 && Number(current.monthly_spend_cap_usd ?? 0) !== limit)) {
          await api("PUT", tenantPath(tenantId, "/ai-policy"), {
            body: {
              zero_cost_mode: false, allowed_classifications: current.allowed_classifications, redact_emails: current.redact_emails,
              expected_version: current.version, monthly_spend_cap_usd: limit > 0 ? limit.toFixed(2) : null,
            },
            idempotencyKey: crypto.randomUUID(),
          });
        }
      }
      // Local runtimes (Ollama) list no fixed models: use what the probe found installed.
      const models = cleanModels(preset.models.length > 0 ? preset.models.map(toModelSpec) : probe.models.map((d) => d.model));
      if (models.length === 0) throw new Error(`${preset.display_name} is running but has no models installed yet.`);
      const created = await api<ProviderConfig>("POST", tenantPath(tenantId, "/ai/providers"), {
        body: { ...common, credential_ref: null, models, enabled: true }, idempotencyKey: crypto.randomUUID(),
      });
      // Make it the default brain for every agent that has no explicit assignment yet.
      const agents = await api<AgentEntry[]>("GET", tenantPath(tenantId, "/ai/agents"));
      let assigned = 0;
      for (const agent of agents.filter((a) => a.assignment === null)) {
        const model = models.find((m) => agent.required_capabilities.every((c) => m.capabilities.includes(c)));
        if (!model) continue;
        try {
          await api("PUT", tenantPath(tenantId, `/ai/agent-routes/${agent.agent_key}`), {
            body: { provider_config_id: created.id, model: model.id, fallbacks: [], expected_version: 0 }, idempotencyKey: crypto.randomUUID(),
          });
          assigned += 1;
        } catch {
          /* policy may refuse a paid brain in zero-cost mode; reported below */
        }
      }
      const policy = await api<AiPolicy>("GET", tenantPath(tenantId, "/ai-policy")).catch(() => null);
      return { name: created.display_name, assigned, paid, zeroCost: policy?.zero_cost_mode === true };
    },
    onSuccess: (s) => {
      setApiKey("");
      setSaved(s);
      toast.success(`${s.name} connected.`);
      void qc.invalidateQueries({ queryKey: providersKey(tenantId) });
      void qc.invalidateQueries({ queryKey: ["ai-agents", tenantId] });
    },
  });
  const submit = (e: FormEvent) => { e.preventDefault(); if (!run.isPending && (!needsKey || apiKey.trim())) run.mutate(); };
  const title = needsKey ? `Add ${preset.display_name} API key` : `Use ${preset.display_name}`;

  return (
    <Dialog open title={title} onClose={onClose}
      footer={saved ? <Button variant="primary" onClick={onClose}>Done</Button> : <><Button onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" form="add-brain" busy={run.isPending} disabled={needsKey && !apiKey.trim()}>Test and save</Button></>}>
      {saved ? (
        <div className="form">
          <Notice tone="success">{saved.name} is connected and tested{saved.assigned > 0 ? `, and now the default brain for ${saved.assigned} agent${saved.assigned === 1 ? "" : "s"}.` : "."}</Notice>
          {saved.paid && saved.zeroCost && <Notice tone="warning">Strict zero-additional-cost mode is on, so paid providers are saved but not used yet. To allow them, open <Link to="/settings/ai">AI providers and policy</Link>, Cost policy.</Notice>}
        </div>
      ) : (
        <form id="add-brain" className="form" onSubmit={submit}>
          <p className="muted">{preset.description}</p>
          {needsKey && <TextField label={`${preset.display_name} API key`} type="password" autoComplete="off" spellCheck={false} required value={apiKey} placeholder={preset.key_hint || undefined} onChange={(e) => setApiKey(e.target.value)} hint="Encrypted at rest. Never shown again." />}
          {!needsKey && <p className="small muted">Ollama must be running and reachable at {preset.base_url}.</p>}
          {paid && (
            <fieldset>
              <legend>Cost</legend>
              <label className="check"><input type="checkbox" checked={allowPaid} onChange={(e) => setAllowPaid(e.target.checked)} /> <span>Let AURA use this paid API (billed by {preset.display_name})</span></label>
              {allowPaid && <TextField label="Monthly limit (USD)" type="number" min={1} step={1} inputMode="numeric" value={cap} onChange={(e) => setCap(e.target.value)} hint="AURA stops using paid AI for the rest of the month at this amount." />}
              {!allowPaid && <p className="hint">The key is saved but not used while zero-cost mode is on.</p>}
            </fieldset>
          )}
          {run.isError && <Notice tone="danger">{run.error instanceof Error && !("status" in run.error) ? run.error.message : aiErrorMessage(run.error)}</Notice>}
        </form>
      )}
    </Dialog>
  );
}

/* ---------------------------------------------------------------- (c) publishing accounts and email */
function AccountsCard() {
  const scope = useScope();
  const channels = useChannels(scope);
  const email = useEmailSettings(scope);
  const active = channels.data?.filter((c) => c.status === "active") ?? [];
  const needsAttention = channels.data?.filter((c) => c.status !== "active") ?? [];
  return (
    <Card title="Publishing accounts and email">
      <ul className="plain">
        <li>
          <strong>Social accounts</strong>{" "}
          {channels.isPending ? <Badge>checking</Badge> : channels.isError ? <StatusPill tone="neutral">unavailable to your role</StatusPill> : active.length === 0 ? <StatusPill tone="warning">none connected</StatusPill> : <StatusPill tone="success">{active.length} connected</StatusPill>}
          {needsAttention.length > 0 && <> <StatusPill tone="danger">{needsAttention.length} need attention</StatusPill></>}{" "}
          <Link to="/settings/channels">{active.length === 0 ? "Connect" : "Manage"}</Link>
        </li>
        <li>
          <strong>Email sending</strong>{" "}
          {email.isPending ? <Badge>checking</Badge> : email.isError ? <StatusPill tone="neutral">unavailable to your role</StatusPill> : email.data.configured ? <StatusPill tone="success">configured</StatusPill> : <StatusPill tone="warning">not set up</StatusPill>}{" "}
          <Link to="/settings/email">{email.data?.configured ? "Manage" : "Set up"}</Link>
        </li>
      </ul>
    </Card>
  );
}
