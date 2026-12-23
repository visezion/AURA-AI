import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setCsrfToken } from "../api/client";
import { ToastProvider } from "../components/Toast";
import { cycleLine } from "../features/campaigns/CampaignDetailPage";
import { ConnectionsPage } from "../features/settings/connections/ConnectionsPage";
import {
  CONNECT_SCOPES, claudeCodeBridgeSnippet, isSelfHostedOrigin, staleConnectionTokens, connectionState, friendlyClient, claudeCodeSnippet, claudeDesktopSnippet, codexConfigSnippet, codexEnvSnippets, mcpUrl, tokenName, tokenPlan,
} from "../features/settings/connections/snippets";
import { MODULES } from "../modules";

let role = "owner";
vi.mock("../tenancy/TenancyProvider", () => ({
  useScope: () => ({ tenantId: "t1", workspaceId: "w1", tenantName: "Org", workspaceName: "Main", role }),
  useTenancy: () => ({ active: { tenant_id: "t1", workspace_id: "w1" }, isAdmin: role === "owner" || role === "admin" }),
}));

const TOKEN = `aura_pat_${"a".repeat(32)}_${"B".repeat(43)}`;
const PRESETS = ["anthropic", "openai", "ollama"].map((key) => ({
  key, display_name: key === "anthropic" ? "Claude (Anthropic)" : key === "openai" ? "OpenAI" : "Ollama", description: `${key} preset`, category: key === "ollama" ? "local" : "cloud",
  connector_type: key === "ollama" ? "ollama" : key === "anthropic" ? "anthropic" : "openai_compatible", base_url: `https://api.${key}.test`, base_url_template: null, url_params: [], base_url_editable: false,
  auth_style: key === "ollama" ? "none" : "bearer", requires_api_key: key !== "ollama", key_hint: "sk-...", billing_mode: key === "ollama" ? "local_no_incremental_cost" : "pay_as_you_go",
  locality: key === "ollama" ? "local" : "remote", billing_configurable: false, locality_configurable: false, settings: {}, models_editable: false, supports_discovery: true, docs_url: "", verified: true, notes: "",
  available: true, unavailable_reason: null,
  models: [{ id: `${key}-model`, display_name: "M", context_tokens: 8000, max_output_tokens: 1000, capabilities: ["text", "json_output"], vision: false }],
}));

type Call = { method: string; url: string; body: Record<string, unknown> | null };
let tokenList: Record<string, unknown>[] = [];
function mockApi(opts: { zeroCost?: boolean } = {}) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ method, url, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null });
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    if (url.endsWith("/access-tokens") && method === "POST") return json({ id: "tok", name: "n", role: "operator", scopes: [], status: "active", expires_at: "2027-03-01T00:00:00Z", created_at: "2026-12-01T00:00:00Z", last_used_at: null, last_used_ip: null, revoked_at: null, created_by_me: true, token: TOKEN }, 201);
    if (url.endsWith("/access-tokens") && method === "GET") return json(tokenList);
    if (url.endsWith("/ai/catalog")) return json({ version: "1", presets: PRESETS });
    if (url.endsWith("/ai/providers") && method === "GET") return json([]);
    if (url.endsWith("/ai/providers/probe")) return json({ healthy: true, latency_ms: 5, detail: "ok", models: [], discovery: "none" });
    if (url.endsWith("/ai/providers") && method === "POST") return json({ id: "prov1", display_name: "Claude (Anthropic)" }, 201);
    if (url.endsWith("/ai/agents")) return json([
      { agent_key: "content", display_name: "Content", purpose: "", task_class: "x", required_capabilities: ["text"], assignment: null },
      { agent_key: "qa", display_name: "QA", purpose: "", task_class: "x", required_capabilities: ["text"], assignment: { agent_key: "qa", provider_config_id: "old", model: null, fallbacks: [], version: 3 } },
    ]);
    if (url.includes("/ai/agent-routes/")) return json({ agent_key: "content" });
    if (url.endsWith("/ai-policy")) return json({ zero_cost_mode: opts.zeroCost ?? true, monthly_spend_cap_usd: null, month_spend_usd: "0", allowed_classifications: [], version: 1 });
    if (url.endsWith("/channels")) return json([{ id: "c1", provider: "mastodon", display_name: "M", account_handle: "@a", status: "active", created_at: "2026-12-01T00:00:00Z", version: 1 }]);
    if (url.endsWith("/email/settings")) return json({ configured: false, tracking_enabled: false, webhook_configured: false });
    return json({}, 404);
  }));
  return calls;
}

function renderPage() {
  setCsrfToken("tok");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<MemoryRouter><QueryClientProvider client={client}><ToastProvider><ConnectionsPage /></ToastProvider></QueryClientProvider></MemoryRouter>);
}
afterEach(() => { vi.unstubAllGlobals(); setCsrfToken(""); role = "owner"; });

describe("connection snippets", () => {
  const url = mcpUrl("https://aura.lan/");
  it("builds the verified client commands from the real address and token", () => {
    expect(url).toBe("https://aura.lan/mcp");
    expect(claudeCodeSnippet(url, TOKEN)).toBe(`claude mcp add --transport http aura https://aura.lan/mcp --header "Authorization: Bearer ${TOKEN}"`);
    const desktop = JSON.parse(claudeDesktopSnippet(url, TOKEN));
    expect(desktop.mcpServers.aura.args).toEqual(["-y", "mcp-remote", url, "--header", "Authorization:${AURA_AUTH}"]);
    expect(desktop.mcpServers.aura.env.AURA_AUTH).toBe(`Bearer ${TOKEN}`);
    expect(codexConfigSnippet(url)).toBe(`[mcp_servers.aura]\nurl = "https://aura.lan/mcp"\nbearer_token_env_var = "AURA_MCP_TOKEN"`);
    expect(codexEnvSnippets(TOKEN).unix).toBe(`export AURA_MCP_TOKEN="${TOKEN}"`);
  });
  it("never grants approve or publish and caps viewers to read-only", () => {
    expect(CONNECT_SCOPES).not.toContain("content:approve");
    expect(CONNECT_SCOPES).not.toContain("publish:schedule");
    expect(tokenPlan("viewer")).toEqual({ role: "viewer", scopes: ["workspace:read", "knowledge:read"] });
    expect(tokenPlan("admin").role).toBe("operator");
    expect(tokenName("claude-code", new Date("2026-12-23T10:00:00Z"))).toBe("Claude Code on 2026-12-23");
  });
});

describe("Connections page", () => {
  it("creates a 90-day token and shows copy-paste blocks with the real token and MCP address", async () => {
    const calls = mockApi();
    renderPage();
    await userEvent.click(screen.getByRole("button", { name: /Connect Claude/ }));
    const dialog = await screen.findByRole("dialog");
    const post = calls.find((c) => c.method === "POST" && c.url.endsWith("/access-tokens"))!;
    expect(post.body).toMatchObject({ role: "operator", expires_in_days: 90, scopes: CONNECT_SCOPES });
    expect(String(post.body!.name)).toMatch(/^Claude Code on \d{4}-\d{2}-\d{2}$/);
    // jsdom runs on localhost, a self-hosted origin: the one-paste bridge setup is shown
    await userEvent.click(within(dialog).getByRole("radio", { name: "Windows" }));
    const win = within(dialog).getByLabelText("Claude Code setup");
    expect(win).toHaveTextContent(`-e AURA_MCP_TOKEN=${TOKEN}`);
    expect(win).toHaveTextContent(`-e AURA_MCP_URL=${window.location.origin}/mcp`);
    expect(win).toHaveTextContent("--ssl-no-revoke --cacert");
    expect(win).toHaveTextContent("-- node");
    await userEvent.click(within(dialog).getByRole("radio", { name: "macOS or Linux" }));
    expect(within(dialog).getByLabelText("Claude Code setup")).toHaveTextContent('AURA_CA_FILE="$HOME/.aura/aura-root-ca.crt"');
    await userEvent.click(within(dialog).getByRole("radio", { name: "Claude Desktop" }));
    expect(within(dialog).getByLabelText("Claude Desktop setup")).toHaveTextContent("aura-mcp-bridge.mjs");
    expect(within(dialog).queryByRole("link", { name: /Download certificate/ })).toBeNull();
  });

  it("shows the Codex config and per-OS environment commands", async () => {
    mockApi();
    renderPage();
    await userEvent.click(screen.getByRole("button", { name: /Connect ChatGPT/ }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("radio", { name: "Windows" }));
    const setup = within(dialog).getByLabelText("Codex setup");
    expect(setup).toHaveTextContent("[mcp_servers.aura]");
    expect(setup).toHaveTextContent(`AURA_MCP_TOKEN = \`"${TOKEN}\`"`);
    expect(setup).toHaveTextContent('config.toml');
  });

  it("adds a Claude API key with the anthropic preset, tests it first and routes unassigned agents only", async () => {
    const calls = mockApi({ zeroCost: true });
    renderPage();
    await waitFor(() => expect(screen.getByRole("button", { name: "Add Claude API key" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "Add Claude API key" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText(/API key/), "sk-ant-secret");
    await userEvent.click(within(dialog).getByLabelText(/Let AURA use this paid API/));
    await userEvent.click(within(dialog).getByRole("button", { name: "Test and save" }));
    expect(await within(dialog).findByText(/now the default brain for 1 agent/)).toBeInTheDocument();
    const order = calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.url.split("/api/v1")[1]}`);
    expect(order.slice(0, 2)).toEqual(["POST /tenants/t1/ai/providers/probe", "POST /tenants/t1/ai/providers"]);
    expect(calls.some((c) => c.method === "PUT" && c.url.endsWith("/ai-policy"))).toBe(false);
    const create = calls.find((c) => c.method === "POST" && c.url.endsWith("/ai/providers"))!;
    expect(create.body).toMatchObject({ preset_key: "anthropic", api_key: "sk-ant-secret", enabled: true, credential_ref: null });
    expect((create.body!.models as { id: string }[]).map((m) => m.id)).toEqual(["anthropic-model"]);
    const routes = calls.filter((c) => c.url.includes("/ai/agent-routes/"));
    expect(routes).toHaveLength(1);
    expect(routes[0].url).toContain("/agent-routes/content");
    expect(routes[0].body).toMatchObject({ provider_config_id: "prov1", model: "anthropic-model", expected_version: 0 });
    expect(within(dialog).getByText(/zero-additional-cost mode is on/)).toBeInTheDocument();
    expect(screen.queryByDisplayValue("sk-ant-secret")).toBeNull();
  });

  it("by default allows the paid brain with a monthly limit before saving it", async () => {
    const calls = mockApi({ zeroCost: true });
    renderPage();
    await waitFor(() => expect(screen.getByRole("button", { name: "Add Claude API key" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "Add Claude API key" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText(/API key/), "sk-ant-secret");
    const limit = within(dialog).getByLabelText(/Monthly limit/);
    await userEvent.clear(limit);
    await userEvent.type(limit, "35");
    await userEvent.click(within(dialog).getByRole("button", { name: "Test and save" }));
    expect(await within(dialog).findByText(/connected and tested/)).toBeInTheDocument();
    const order = calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.url.split("/api/v1")[1]}`);
    expect(order.slice(0, 3)).toEqual(["POST /tenants/t1/ai/providers/probe", "PUT /tenants/t1/ai-policy", "POST /tenants/t1/ai/providers"]);
    const policy = calls.find((c) => c.method === "PUT" && c.url.endsWith("/ai-policy"))!;
    expect(policy.body).toMatchObject({ zero_cost_mode: false, monthly_spend_cap_usd: "35.00", expected_version: 1 });
  });

  it("uses the openai preset for the OpenAI button and needs no key field for Ollama", async () => {
    const calls = mockApi();
    renderPage();
    await waitFor(() => expect(screen.getByRole("button", { name: "Add OpenAI API key" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "Add OpenAI API key" }));
    await userEvent.type(within(await screen.findByRole("dialog")).getByLabelText(/API key/), "sk-openai");
    await userEvent.click(screen.getByRole("button", { name: "Test and save" }));
    await waitFor(() => expect(calls.find((c) => c.method === "POST" && c.url.endsWith("/ai/providers"))?.body).toMatchObject({ preset_key: "openai", api_key: "sk-openai" }));
  });

  it("lists publishing and email status and hides AI key buttons from non-admins", async () => {
    role = "operator";
    mockApi();
    renderPage();
    expect(await screen.findByText("1 connected")).toBeInTheDocument();
    expect(await screen.findByText("not set up")).toBeInTheDocument();
    expect(screen.getByText(/Only organization owners and admins can add AI keys/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add Claude API key" })).toBeNull();
  });
});

describe("simplified modules and autopilot log", () => {
  it("no longer lists placeholder automation, integrations or knowledge modules", () => {
    const keys = MODULES.map((m) => m.key);
    for (const k of ["automation", "integrations", "knowledge", "agents", "social", "audit", "health"]) expect(keys).not.toContain(k);
    expect(keys).toEqual(["command-center", "products", "research", "campaigns", "content", "audience", "analytics", "settings"]);
    expect(MODULES.every((m) => m.available)).toBe(true);
  });
  it("summarises a run in plain words", () => {
    expect(cycleLine({ drafted: 2, submitted: 2, failures: 0 })).toBe("2 drafted, 2 sent for approval");
    expect(cycleLine({})).toBe("Nothing needed doing");
  });
});

const baseToken = { id: "tok", name: "Claude Code on 2026-12-23", role: "operator", scopes: [], status: "active" as const, expires_at: "2027-03-01T00:00:00Z", created_at: "2026-12-01T00:00:00Z", last_used_at: null, last_used_ip: null, last_client_name: null, last_client_version: null, last_client_at: null, revoked_at: null, created_by_me: true };

describe("connection status", () => {
  afterEach(() => { tokenList = []; vi.unstubAllGlobals(); });

  it("says plainly whether Claude or ChatGPT has connected", () => {
    const now = Date.parse("2026-12-23T12:00:00Z");
    expect(connectionState(baseToken, now)).toMatchObject({ state: "waiting", label: "Not connected yet" });
    const live = { ...baseToken, last_client_name: "claude-code", last_client_version: "2.1.0", last_client_at: "2026-12-23T11:58:00Z" };
    expect(connectionState(live, now)).toMatchObject({ state: "connected", tone: "success", detail: "Claude Code 2.1.0, last seen 2 min ago" });
    expect(connectionState({ ...live, last_client_at: "2026-12-23T09:00:00Z" }, now)).toMatchObject({ state: "idle" });
    expect(connectionState({ ...live, status: "revoked" }, now)).toMatchObject({ state: "disconnected" });
    expect(friendlyClient("codex-mcp-client")).toBe("Codex (ChatGPT)");
    expect(friendlyClient("mcp-remote")).toBe("Claude Desktop (mcp-remote)");
  });

  it("lists connections with a live status and turns the setup dialog green once the client connects", async () => {
    tokenList = [{ ...baseToken, id: "old", name: "ChatGPT (Codex) on 2026-12-20", last_client_name: "codex-mcp-client", last_client_version: "0.5", last_client_at: new Date().toISOString() }];
    mockApi();
    renderPage();
    const list = await screen.findByRole("heading", { name: "Your connections" });
    const section = list.closest("section")!;
    expect(await within(section).findByText("ChatGPT (Codex) on 2026-12-20")).toBeInTheDocument();
    expect(within(section).getByText("Connected")).toBeInTheDocument();
    expect(within(section).getByText(/Codex \(ChatGPT\) 0.5, last seen just now/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Connect Claude/ }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Waiting for Claude Code to connect/)).toBeInTheDocument();
    tokenList = [...tokenList, { ...baseToken, last_client_name: "claude-code", last_client_version: "2.1.0", last_client_at: new Date().toISOString() }];
    expect(await within(dialog).findByText(/Claude Code 2.1.0, last seen just now/, {}, { timeout: 8000 })).toBeInTheDocument();
  }, 15000);
});

describe("self-hosted detection", () => {
  it("uses the bridge for private hosts and the direct URL for public ones", () => {
    for (const o of ["https://172.16.43.152", "https://10.0.0.5", "https://192.168.1.2", "https://aura.lan", "http://localhost:5173"]) expect(isSelfHostedOrigin(o)).toBe(true);
    for (const o of ["https://app.aura.example", "https://8.8.8.8", "https://172.32.0.1"]) expect(isSelfHostedOrigin(o)).toBe(false);
  });
});

describe("one-paste bridge setup", () => {
  it("registers Claude Code on the same line it removes the old entry, then checks it", () => {
    for (const os of ["windows", "unix"] as const) {
      const lines = claudeCodeBridgeSnippet("https://172.16.43.152", "aura_pat_x_y", os).split(/\r?\n/);
      const register = lines.find((l) => l.includes("claude mcp add"));
      expect(register).toMatch(/^claude mcp remove aura -s user .*; claude mcp add -s user aura /);
      expect(lines.filter((l) => l.includes("claude mcp remove"))).toHaveLength(1);
      expect(lines[lines.length - 1]).toMatch(/^claude mcp list \| (Select-String|grep) aura$/);
    }
  });

  it("retires only this user's never-used tokens of the same kind", () => {
    const base = { role: "operator", scopes: [], status: "active", expires_at: "2027-03-01T00:00:00Z", created_at: "2026-12-23T00:00:00Z", last_used_at: null, last_used_ip: null, last_client_at: null, revoked_at: null, created_by_me: true };
    const tokens = [
      { ...base, id: "new", name: "Claude Code on 2026-12-23" },
      { ...base, id: "unused", name: "Claude Code on 2026-12-22" },
      { ...base, id: "used", name: "Claude Code on 2026-12-21", last_client_at: "2026-12-21T10:00:00Z" },
      { ...base, id: "other-user", name: "Claude Code on 2026-12-20", created_by_me: false },
      { ...base, id: "codex", name: "ChatGPT (Codex) on 2026-12-20" },
      { ...base, id: "revoked", name: "Claude Code on 2026-12-19", status: "revoked" },
      { ...base, id: "manual", name: "My script" },
    ] as unknown as Parameters<typeof staleConnectionTokens>[0];
    expect(staleConnectionTokens(tokens, "claude-code", "new").map((t) => t.id)).toEqual(["unused"]);
  });
});
