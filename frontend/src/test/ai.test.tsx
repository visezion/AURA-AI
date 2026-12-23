import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, setCsrfToken } from "../api/client";
import { ToastProvider } from "../components/Toast";
import { AiSettings } from "../features/settings/AiSettings";
import { aiErrorMessage, fillUrlTemplate, modelOptionValue, parseModelOption } from "../features/settings/ai/aiApi";

vi.mock("../tenancy/TenancyProvider", () => ({
  useTenancy: () => ({ active: { tenant_id: "t1", workspace_id: "w1" }, isAdmin: true }),
}));

const PRESET = (over: Record<string, unknown>) => ({
  description: "d", category: "cloud", base_url_template: null, url_params: [], base_url_editable: false, auth_style: "bearer",
  requires_api_key: true, key_hint: "", billing_mode: "pay_as_you_go", locality: "remote", billing_configurable: true, locality_configurable: false,
  settings: {}, models: [], models_editable: false, supports_discovery: true, docs_url: "", verified: true, notes: "", available: true, unavailable_reason: null, ...over,
});
const CATALOG = {
  version: "test-1",
  presets: [
    PRESET({ key: "anthropic", display_name: "Anthropic Claude", connector_type: "anthropic", base_url: "https://api.anthropic.com", auth_style: "x-api-key",
      models: [{ id: "claude-sonnet-4-5", display_name: "Sonnet", context_tokens: 200000, max_output_tokens: 64000, capabilities: ["text", "streaming", "json_output"], vision: true }] }),
    PRESET({ key: "ollama", display_name: "Ollama", category: "local", connector_type: "ollama", base_url: "http://localhost:11434", requires_api_key: false, auth_style: "none",
      billing_mode: "local_no_incremental_cost", locality: "local", billing_configurable: false, available: false, unavailable_reason: "Private hosts are disabled." }),
  ],
};
const POLICY = { tenant_id: "t1", zero_cost_mode: true, monthly_spend_cap_usd: null, month_spend_usd: "0", allowed_classifications: ["public", "internal"], redact_emails: false, version: 0 };
const PROVIDER = {
  id: "p1", tenant_id: "t1", connector_type: "anthropic", display_name: "Claude", base_url: "https://api.anthropic.com", credential_configured: true, credential_kind: "secret",
  preset_key: "anthropic", settings: {}, billing_mode: "pay_as_you_go", locality: "remote", allowed_classifications: ["public", "internal"],
  models: [{ id: "claude-sonnet-4-5", context_tokens: 200000, max_output_tokens: 64000, capabilities: ["text", "streaming", "json_output"], input_cost_per_mtok_usd: null, output_cost_per_mtok_usd: null }],
  allowance_remaining: null, enabled: true, version: 1, last_health_status: null, last_health_at: null,
};
const AGENTS = [
  { agent_key: "content.writer", display_name: "Content writer", purpose: "Drafts content.", task_class: "content_generation", required_capabilities: ["text", "json_output"], assignment: null },
];

type Call = { method: string; url: string; body: Record<string, unknown> | null };

function mockApi(providers: unknown[]) {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({ method, url, body });
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    if (url.endsWith("/ai/catalog")) return json(CATALOG);
    if (url.endsWith("/ai/providers") && method === "GET") return json(providers);
    if (url.endsWith("/ai/providers/probe")) return json({ healthy: true, latency_ms: 42, detail: "ok", models: [], discovery: "ok" });
    if (url.endsWith("/ai/providers") && method === "POST") return json({ ...PROVIDER }, 201);
    if (url.endsWith("/ai-policy")) return json(POLICY);
    if (url.endsWith("/ai/agents")) return json(AGENTS);
    if (url.includes("/ai/agent-routes/")) return json({ agent_key: "content.writer", provider_config_id: "p1", model: "claude-sonnet-4-5", fallbacks: [], version: 1 });
    return json({}, 404);
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

function renderAi() {
  setCsrfToken("tok");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><ToastProvider><AiSettings /></ToastProvider></QueryClientProvider>);
}
afterEach(() => { vi.unstubAllGlobals(); setCsrfToken(""); });

describe("AI provider helpers", () => {
  it("fills URL templates and refuses incomplete ones", () => {
    expect(fillUrlTemplate("https://{resource}.openai.azure.com/openai", { resource: "my-aoai" })).toBe("https://my-aoai.openai.azure.com/openai");
    expect(fillUrlTemplate("https://{resource}.x", { resource: " " })).toBeNull();
    expect(fillUrlTemplate("https://{resource}.x", { resource: "a/b" })).toBe("https://a%2Fb.x");
  });
  it("round-trips assignment options and maps AI error codes", () => {
    expect(parseModelOption(modelOptionValue("p1", "m"))).toEqual({ provider_config_id: "p1", model: "m" });
    expect(parseModelOption(modelOptionValue("p1", null))).toEqual({ provider_config_id: "p1", model: null });
    expect(parseModelOption("")).toBeNull();
    expect(aiErrorMessage(new ApiError(422, "api_key_invalid"))).toMatch(/does not look valid/);
    expect(aiErrorMessage(new ApiError(422, "paid_providers_acknowledgement_required"))).toMatch(/Confirm/);
    expect(aiErrorMessage(new ApiError(409, "version_conflict"))).toMatch(/Reload/);
  });
});

describe("AiSettings", () => {
  it("adds Claude: pick, paste key (masked), test, save; the key goes only in request bodies", async () => {
    const calls = mockApi([]);
    const user = userEvent.setup();
    renderAi();
    await user.click(await screen.findByRole("button", { name: "Add your first AI provider" }));
    expect(screen.getByRole("button", { name: /Ollama/ })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: /Anthropic Claude/ }));

    const keyField = screen.getByLabelText("API key");
    expect(keyField).toHaveAttribute("type", "password");
    expect(screen.getByLabelText("Base URL")).toHaveValue("https://api.anthropic.com");
    await user.type(keyField, "sk-ant-test-key-123456");

    await user.click(screen.getByRole("button", { name: "Test connection" }));
    expect(await screen.findByText(/Connected \(42 ms\)/)).toBeInTheDocument();
    const probe = calls.find((c) => c.url.endsWith("/probe"))!;
    expect(probe.body).toMatchObject({ connector_type: "anthropic", api_key: "sk-ant-test-key-123456", preset_key: "anthropic" });

    await user.click(screen.getByRole("button", { name: "Save provider" }));
    await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/ai/providers"))).toBe(true));
    const create = calls.find((c) => c.method === "POST" && c.url.endsWith("/ai/providers"))!;
    expect(create.body).toMatchObject({ connector_type: "anthropic", preset_key: "anthropic", api_key: "sk-ant-test-key-123456", billing_mode: "pay_as_you_go" });
    expect((create.body!.models as { id: string }[]).map((m) => m.id)).toEqual(["claude-sonnet-4-5"]);
    // No URL ever carries the key.
    expect(calls.every((c) => !c.url.includes("sk-ant"))).toBe(true);
  });

  it("lists providers without exposing keys and offers rotate / test / remove", async () => {
    mockApi([PROVIDER]);
    renderAi();
    expect(await screen.findByText("API key stored encrypted", { exact: false })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rotate key" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Test connection" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove" })).toBeInTheDocument();
  });

  it("assigns a brain to an agent with the expected version and explains zero-cost blocking", async () => {
    const calls = mockApi([PROVIDER]);
    const user = userEvent.setup();
    renderAi();
    await user.click(await screen.findByRole("tab", { name: "Brains" }));
    const select = await screen.findByLabelText("Primary brain for Content writer");
    await user.selectOptions(select, modelOptionValue("p1", "claude-sonnet-4-5"));
    expect(screen.getByText(/blocked by zero-cost mode/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Add fallback" }));
    expect(screen.getByLabelText("Fallback 1 for Content writer")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove fallback 1 for Content writer" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    const put = calls.find((c) => c.method === "PUT")!;
    expect(put.url).toContain("/ai/agent-routes/content.writer");
    expect(put.body).toEqual({ provider_config_id: "p1", model: "claude-sonnet-4-5", fallbacks: [], expected_version: 0 });
  });

  it("explains strict zero-cost mode and requires acknowledgement to allow paid providers", async () => {
    const calls = mockApi([]);
    const user = userEvent.setup();
    renderAi();
    await user.click(await screen.findByRole("tab", { name: "Cost policy" }));
    expect(await screen.findByText(/Strict zero-additional-cost mode is ON/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Allow paid providers..." }));
    const dialog = screen.getByRole("dialog");
    const submit = within(dialog).getByRole("button", { name: "Allow paid providers" });
    expect(submit).toBeDisabled();
    await user.type(within(dialog).getByLabelText("Monthly spend cap (USD)"), "25");
    expect(submit).toBeDisabled();
    await user.click(within(dialog).getByLabelText(/I understand paid providers/));
    expect(submit).toBeEnabled();
    await user.click(submit);
    await waitFor(() => expect(calls.some((c) => c.method === "PUT" && c.url.endsWith("/ai-policy"))).toBe(true));
    expect(calls.find((c) => c.method === "PUT")!.body).toMatchObject({ zero_cost_mode: false, monthly_spend_cap_usd: "25.00", acknowledge_paid_providers: true, allow_uncapped_spend: false, expected_version: 0 });
  });
});
