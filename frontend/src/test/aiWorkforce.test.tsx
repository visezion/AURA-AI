import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setCsrfToken } from "../api/client";
import { AiWorkforceSettings } from "../features/oversight/AiWorkforceSettings";
import { formatCost, formatPercent, formatRateDelta, formatSeconds, type AgentScorecard } from "../features/oversight/performanceApi";

vi.mock("../tenancy/TenancyProvider", () => ({
  useScope: () => ({ tenantId: "t1", workspaceId: "w1", tenantName: "Org", workspaceName: "Main", role: "viewer" }),
}));

const RATE = { previous: null, delta: null };
const TREND = { previous_runs: 0, runs_delta: 3, completion_rate: RATE, failure_rate: RATE, median_seconds: RATE, tokens: RATE };
const WRITER: AgentScorecard = {
  agent_key: "content.writer", runs: 8, finished: 8, succeeded: 4, failed: 3, blocked: 1, cancelled: 0, in_progress: 0,
  completion_rate: 0.5, failure_rate: 0.375, blocked_rate: 0.125,
  top_error_codes: [{ key: "context_window_exceeded", count: 3 }],
  median_seconds: 20, p90_seconds: 75, avg_steps: 4.5,
  consumption: { requests: 2, input_tokens: 110, output_tokens: 55, cost_estimate_usd: "0.5000", cost_certain: false, requests_without_cost: 1, mix: [{ connector_type: "ollama", model: "llama3", requests: 2 }] },
  qa: { evaluated: 3, passed: 1, warned: 1, failed: 1, top_reasons: [{ key: "claims_evidence", count: 2 }] },
  human: { approved: 1, rejected: 1, awaiting_decision: 1 },
  downstream: { published_assets: 1, tracked_clicks: null },
  trend: { ...TREND, completion_rate: { previous: 1, delta: -0.5 } },
  suggestions: [{ id: "content.writer:repeated_error:context_window_exceeded", agent_key: "content.writer", rule: "repeated_error", severity: "attention", text: "content.writer failed 3 times with context_window_exceeded: raise the model context window or switch to a model with a larger one.", evidence: {} }],
};
const RESEARCH: AgentScorecard = {
  agent_key: "research.analyst", runs: 1, finished: 0, succeeded: 0, failed: 0, blocked: 0, cancelled: 0, in_progress: 1,
  completion_rate: null, failure_rate: null, blocked_rate: null, top_error_codes: [], median_seconds: null, p90_seconds: null, avg_steps: null,
  consumption: null, qa: null, human: null, downstream: null, trend: TREND, suggestions: [],
};

function mockApi(agents: AgentScorecard[]) {
  const urls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    urls.push(url);
    const body = { days: 30, product_id: null, period_start: "2026-11-23T00:00:00Z", period_end: "2026-12-23T00:00:00Z", agents };
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
  return urls;
}

function renderIt() {
  setCsrfToken("tok");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><MemoryRouter><AiWorkforceSettings /></MemoryRouter></QueryClientProvider>);
}
afterEach(() => { vi.unstubAllGlobals(); setCsrfToken(""); });

describe("performance formatting", () => {
  it("shows Not recorded for missing values", () => {
    expect(formatPercent(null)).toBe("Not recorded");
    expect(formatPercent(0.375)).toBe("38%");
    expect(formatSeconds(null)).toBe("Not recorded");
    expect(formatSeconds(75)).toBe("1m 15s");
    expect(formatRateDelta(null)).toBe("No previous data");
    expect(formatRateDelta(-0.5)).toBe("-50 pts");
    expect(formatCost({ ...WRITER.consumption!, cost_estimate_usd: null, cost_certain: null })).toBe("Not recorded");
    expect(formatCost(WRITER.consumption!)).toBe("$0.5000 (estimate)");
  });
});

describe("AiWorkforceSettings", () => {
  it("renders a scorecard with suggestions and flags unrecorded metrics", async () => {
    mockApi([WRITER, RESEARCH]);
    renderIt();
    expect(await screen.findByText("Content writer")).toBeInTheDocument();
    expect(screen.getByText("50%")).toBeInTheDocument();
    expect(screen.getByText(/raise the model context window/)).toBeInTheDocument();
    expect(screen.getByText("$0.5000 (estimate)")).toBeInTheDocument();
    expect(screen.getByText(/Suggestions are advisory/)).toBeInTheDocument();
    // The research agent has no linked requests, QA, reviews or publications: all "Not recorded".
    expect(screen.getByText("Research analyst")).toBeInTheDocument();
    expect(screen.getAllByText("Not recorded").length).toBeGreaterThanOrEqual(9);
    expect(screen.getByText("No suggestions: nothing in the recorded data stands out.")).toBeInTheDocument();
  });

  it("shows Not recorded for tracked clicks when no link is tracked and refetches per period", async () => {
    const urls = mockApi([WRITER]);
    renderIt();
    expect(await screen.findByText("No tracked link on its publications")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("radio", { name: "90 days" }));
    await waitFor(() => expect(urls.some((u) => u.includes("agent-performance") && u.includes("days=90"))).toBe(true));
  });

  it("explains an empty period", async () => {
    mockApi([]);
    renderIt();
    expect(await screen.findByText("No agent runs in this period")).toBeInTheDocument();
  });
});
