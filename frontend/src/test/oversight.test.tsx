import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setCsrfToken } from "../api/client";
import { ToastProvider } from "../components/Toast";
import { RecentRunsCard } from "../features/oversight/AgentRuns";
import { ActivitySettings } from "../features/oversight/ActivitySettings";
import { actionLabel, agentLabel, canSeeAudit, canSeeHealth, runDurationSeconds } from "../features/oversight/api";
import { HealthIndicator } from "../features/oversight/HealthIndicator";
import { describeHistory, SystemSettings } from "../features/oversight/SystemSettings";

let role = "admin";
vi.mock("../tenancy/TenancyProvider", () => ({
  useScope: () => ({ tenantId: "t1", workspaceId: "w1", tenantName: "Org", workspaceName: "Main", role }),
}));

const RUN = { id: "r1", agent_key: "content.writer", status: "succeeded", error_code: null, product_id: "p1", product_name: "Acme", step_count: 3, created_at: "2026-12-20T10:00:00Z", started_at: "2026-12-20T10:00:00Z", finished_at: "2026-12-20T10:01:30Z", asset_ids: ["a1"] };
const FAILED = { ...RUN, id: "r2", status: "failed", error_code: "ai_unavailable", asset_ids: [] };
const EVENT = { id: "e1", workspace_id: "w1", actor_user_id: "u1", actor_name: "Ada Admin", actor_email: "ada@example.test", action: "content.approved", resource_type: "content", resource_id: "c1", via_token_id: "tok1", via_token_name: "CI token", created_at: "2026-12-20T10:00:00Z" };
const RETENTION = { retention_days: null, version: 0, min_days: 90, max_days: 3650, last_purged_at: null, last_purged_count: null, idempotent_replay: false };
const HEALTH = {
  generated_at: "2026-12-20T10:00:00Z", status: "attention", attention: ["ai_provider_unhealthy", "failed_jobs"], stops: [],
  dependencies: { database: "up", cache: "up" },
  providers: [{ id: "pv1", display_name: "Local Ollama", connector_type: "ollama", enabled: true, last_health_status: "unhealthy", last_health_at: "2026-12-20T09:59:00Z", checks_24h: 2, uptime_24h: 0.5, avg_latency_ms_24h: 60, history: [{ checked_at: "2026-12-20T09:00:00Z", healthy: true, latency_ms: 120, source: "scheduled" }, { checked_at: "2026-12-20T09:59:00Z", healthy: false, latency_ms: 0, source: "manual" }] }],
  channels: [], jobs: { queued: 1, running: 0, succeeded: 5, failed: 0, dead_lettered: 1, cancelled: 0 }, oldest_queued_seconds: 30,
  recent_failures: [{ id: "j1", type: "content.publish", status: "dead_lettered", attempts: 3, error_code: "boom", at: "2026-12-20T09:00:00Z" }],
  agent_runs: { runs_24h: 4, failed_24h: 1, failure_rate_24h: 0.25 },
};

type Call = { method: string; url: string; body: Record<string, unknown> | null };
function mockApi(overrides: { runs?: unknown[]; health?: unknown } = {}) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ method, url, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null });
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    if (url.includes("/agent-run-stats")) return json([{ agent_key: "content.writer", runs: 2, succeeded: 1, failed: 1, last_run_at: RUN.created_at, last_status: "failed" }]);
    if (url.includes("/agent-runs")) return json(overrides.runs ?? [RUN, FAILED]);
    if (url.includes("/audit-events/export")) return new Response("a,b\n", { status: 200, headers: { "Content-Type": "text/csv" } });
    if (url.includes("/audit-events")) return json([EVENT]);
    if (url.includes("/audit-retention") && method === "PUT") return json({ ...RETENTION, retention_days: 365, version: 1 });
    if (url.includes("/audit-retention")) return json(RETENTION);
    if (url.includes("/ai/providers/pv1/health")) return json({ provider_id: "pv1", healthy: true, latency_ms: 80, detail: "", models_discovered: 0 });
    if (url.endsWith("/health")) return json(overrides.health ?? HEALTH);
    return json({}, 404);
  }));
  return calls;
}

function renderWith(node: React.ReactNode) {
  setCsrfToken("tok");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><ToastProvider><MemoryRouter>{node}</MemoryRouter></ToastProvider></QueryClientProvider>);
}
afterEach(() => { vi.unstubAllGlobals(); setCsrfToken(""); role = "admin"; });

describe("helpers", () => {
  it("mirrors the backend role gates", () => {
    expect(canSeeAudit("admin")).toBe(true);
    expect(canSeeAudit("operator")).toBe(false);
    expect(canSeeHealth("operator")).toBe(true);
    expect(canSeeHealth("viewer")).toBe(false);
  });
  it("produces readable labels and durations", () => {
    expect(agentLabel("content.writer")).toBe("Content writer");
    expect(actionLabel("content.approved")).toBe("Approved (content)");
    expect(actionLabel("audit.exported")).toBe("Exported the audit log");
    expect(runDurationSeconds(RUN)).toBe(90);
    expect(runDurationSeconds({ started_at: null, finished_at: null })).toBeNull();
  });
  it("summarises provider history as text", () => {
    expect(describeHistory([])).toMatch(/No checks/);
    expect(describeHistory(HEALTH.providers[0].history)).toBe("1 of 2 recent checks passed, average response 120 ms. Latest check failed.");
  });
});

describe("RecentRunsCard", () => {
  it("shows the latest runs with a link to the produced content and the failure reason", async () => {
    const calls = mockApi();
    renderWith(<RecentRunsCard />);
    expect(await screen.findAllByText("Content writer")).toHaveLength(2);
    expect(screen.getByRole("link", { name: "Open draft" })).toHaveAttribute("href", "/content/a1");
    expect(screen.getByText("ai_unavailable")).toBeInTheDocument();
    expect(calls[0].url).toContain("/tenants/t1/workspaces/w1/agent-runs");
    expect(calls[0].url).toContain("limit=8");
  });

  it("explains an empty history instead of inventing activity", async () => {
    mockApi({ runs: [] });
    renderWith(<RecentRunsCard />);
    expect(await screen.findByText(/No agent has run yet/)).toBeInTheDocument();
  });

  it("opens the full history with filters and run details", async () => {
    const calls = mockApi();
    renderWith(<RecentRunsCard />);
    await userEvent.click(await screen.findByRole("button", { name: "View all runs" }));
    const dialog = await screen.findByRole("dialog", { name: "Agent runs" });
    await userEvent.selectOptions(within(dialog).getByLabelText("Status"), "failed");
    await waitFor(() => expect(calls.some((c) => c.url.includes("status=failed"))).toBe(true));
    const rows = await within(dialog).findAllByRole("button", { name: "Details" });
    await userEvent.click(rows[0]);
    expect(within(dialog).getByText("Produced")).toBeInTheDocument();
  });
});

describe("ActivitySettings", () => {
  it("lists activity with actor names and token attribution, and searches server-side", async () => {
    const calls = mockApi();
    renderWith(<ActivitySettings />);
    expect(await screen.findByText("Ada Admin")).toBeInTheDocument();
    expect(screen.getByText("CI token")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Search"), "approved");
    await waitFor(() => expect(calls.some((c) => c.url.includes("/audit-events") && c.url.includes("q=approved"))).toBe(true));
  });

  it("lets only the owner change retention; admins see it read-only", async () => {
    mockApi();
    renderWith(<ActivitySettings />);
    expect(await screen.findByText("Activity is kept forever.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save retention" })).toBeNull();
    expect(screen.getByText(/Only the organization owner/)).toBeInTheDocument();
  });

  it("saves retention for the owner with the expected version", async () => {
    role = "owner";
    const calls = mockApi();
    renderWith(<ActivitySettings />);
    await userEvent.selectOptions(await screen.findByLabelText("Keep activity for"), "365");
    await userEvent.click(screen.getByRole("button", { name: "Save retention" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ retention_days: 365, expected_version: 0 });
  });

  it("is not offered to operators", () => {
    role = "operator";
    mockApi();
    renderWith(<ActivitySettings />);
    expect(screen.getByText(/available to admins and owners/)).toBeInTheDocument();
  });
});

describe("SystemSettings", () => {
  it("explains what needs attention and shows provider history, queues and failures", async () => {
    mockApi();
    renderWith(<SystemSettings />);
    expect(await screen.findByText("Needs attention")).toBeInTheDocument();
    expect(screen.getByText("An AI provider is not responding")).toBeInTheDocument();
    expect(screen.getAllByText(/1 of 2 recent checks passed/).length).toBeGreaterThan(0);
    expect(screen.getByRole("img", { name: /Local Ollama: 1 of 2/ })).toBeInTheDocument();
    expect(screen.getByText("boom")).toBeInTheDocument();
  });

  it("runs 'Check now' through the existing provider health endpoint", async () => {
    const calls = mockApi();
    renderWith(<SystemSettings />);
    await userEvent.click(await screen.findByRole("button", { name: "Check now" }));
    await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url.includes("/ai/providers/pv1/health"))).toBe(true));
  });

  it("hides 'Check now' from operators, who cannot manage providers", async () => {
    role = "operator";
    mockApi();
    renderWith(<SystemSettings />);
    await screen.findByText("Local Ollama");
    expect(screen.queryByRole("button", { name: "Check now" })).toBeNull();
  });

  it("is not offered to viewers", () => {
    role = "viewer";
    mockApi();
    renderWith(<SystemSettings />);
    expect(screen.getByText(/available to operators/)).toBeInTheDocument();
  });
});

describe("HealthIndicator", () => {
  it("stays quiet when healthy and warns when something needs attention", async () => {
    mockApi({ health: { ...HEALTH, status: "ok", attention: [] } });
    const quiet = renderWith(<HealthIndicator />);
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    expect(quiet.container.querySelector(".health-flag")).toBeNull();
    quiet.unmount();
    mockApi();
    renderWith(<HealthIndicator />);
    expect(await screen.findByRole("link", { name: /System needs attention/ })).toHaveAttribute("href", "/settings/system");
  });
});
