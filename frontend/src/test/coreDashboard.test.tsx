import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../components/Toast";
import { CoreDashboard } from "../features/home/CoreDashboard";
import { firstNameOf, formatUsd, greetingFor, initialsOf } from "../features/home/greeting";
import { matchIntent } from "../features/home/intents";
import { deriveNextSteps } from "../features/home/nextSteps";
import { friendlyRunReason, pickNotableRun, researchState } from "../features/home/runReasons";

vi.mock("../tenancy/TenancyProvider", () => ({
  useScope: () => ({ tenantId: "t1", workspaceId: "w1", tenantName: "Org", workspaceName: "Main", role: "admin" }),
  useTenancy: () => ({ isAdmin: true, active: { tenant_id: "t1", workspace_id: "w1", tenant_name: "Org", workspace_name: "Main", membership_role: "admin" } }),
}));
vi.mock("../auth/AuthProvider", () => ({
  useIdentity: () => ({ subject: "s1", display_name: "Victor Oluwasusi", email: "v@example.test" }),
}));

describe("intent matcher", () => {
  const nav = (text: string) => { const i = matchIntent(text); return i?.kind === "navigate" ? i.to : i?.kind ?? null; };
  it("sends writing requests to the generate dialog with the goal prefilled", () => {
    expect(nav("Write a post about our launch")).toBe("/content?new=1&goal=a%20post%20about%20our%20launch");
    expect(nav("draft a thread on onboarding")).toContain("/content?new=1&goal=");
  });
  it("routes research requests to the right tab", () => {
    expect(nav("research competitors")).toBe("/competitors");
    expect(nav("check our seo keywords")).toBe("/seo");
    expect(nav("market trends please")).toBe("/market-intelligence");
  });
  it("opens the campaign dialog, connections, approvals and the stop dialog", () => {
    expect(nav("plan a campaign for spring")).toBe("/campaigns?new=1");
    expect(nav("connect claude")).toBe("/settings/connections");
    expect(nav("add my openai api key")).toBe("/settings/connections");
    expect(nav("approve the waiting drafts")).toBe("/content?status=in_review");
    expect(nav("stop the autopilot")).toBe("stop");
    expect(nav("pause everything")).toBe("stop");
  });
  it("falls back to the palette, and ignores empty input", () => {
    const other = matchIntent("banana smoothie");
    expect(other).toMatchObject({ kind: "palette", query: "banana smoothie" });
    expect(matchIntent("   ")).toBeNull();
  });
});

describe("next steps", () => {
  const base = { isAdmin: true, providers: 0, productCount: 1, productsWithSources: 0, firstProductId: "p1", channels: 0, campaigns: 0 };
  it("derives each checkbox from real counts", () => {
    const steps = deriveNextSteps(base);
    expect(steps.map((s) => [s.key, s.done])).toEqual([["provider", false], ["knowledge", false], ["channel", false], ["campaign", false]]);
    const done = deriveNextSteps({ ...base, providers: 2, productsWithSources: 1, channels: 1, campaigns: 3 });
    expect(done.every((s) => s.done === true)).toBe(true);
    expect(done.find((s) => s.key === "knowledge")?.to).toBe("/products/p1");
  });
  it("reports unknown state as null and hides admin-only steps from others", () => {
    expect(deriveNextSteps({ ...base, providers: null })[0].done).toBeNull();
    expect(deriveNextSteps({ ...base, isAdmin: false }).map((s) => s.key)).toEqual(["knowledge", "campaign"]);
    expect(deriveNextSteps({ ...base, productCount: 0, productsWithSources: null })[1].done).toBe(false);
  });
});

describe("run reasons", () => {
  it("maps known error codes to plain words and prettifies unknown ones", () => {
    expect(friendlyRunReason("gateway_policy_blocked")).toMatch(/connect one in Settings > Connections/i);
    expect(friendlyRunReason("some_new_code")).toBe("Some new code.");
    expect(friendlyRunReason(null)).toBeNull();
  });
  it("picks the newest blocked or failed run, else the newest", () => {
    const runs = [{ status: "succeeded", created_at: "3" }, { status: "blocked", created_at: "2" }, { status: "failed", created_at: "1" }];
    expect(pickNotableRun(runs)?.created_at).toBe("2");
    expect(pickNotableRun([runs[0]])?.created_at).toBe("3");
    expect(pickNotableRun([])).toBeNull();
  });
  it("derives the Research chip from the newest research run", () => {
    expect(researchState([{ agent_key: "research.market", status: "blocked" }]).label).toBe("Blocked");
    expect(researchState([{ agent_key: "content.writer", status: "failed" }, { agent_key: "seo.audit", status: "running" }]).label).toBe("Running");
    expect(researchState([]).label).toBe("Ready");
  });
});

describe("greeting helpers", () => {
  it("formats names, greeting and money", () => {
    expect(greetingFor(9)).toBe("Good morning");
    expect(greetingFor(20)).toBe("Good evening");
    expect(firstNameOf("Victor Oluwasusi")).toBe("Victor");
    expect(initialsOf("Victor Oluwasusi")).toBe("VO");
    expect(initialsOf("victor@example.test")).toBe("V");
    expect(formatUsd("0.00")).toBe("$0");
    expect(formatUsd("12.5")).toBe("$12.50");
  });
});

function Probe() {
  const l = useLocation();
  return <p data-testid="where">{l.pathname}{l.search}</p>;
}

function stubApi() {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url.includes("/emergency-stop")) return json([]);
    if (url.includes("/ai-policy")) return json({ zero_cost_mode: true, monthly_spend_cap_usd: null, month_spend_usd: "0.00", allowed_classifications: [], version: 1 });
    if (url.includes("/ai/providers")) return json([]);
    if (url.includes("/knowledge/sources")) return json([]);
    if (url.includes("/products")) return json({ items: [{ id: "p1", name: "MailBridge" }], next_cursor: null });
    if (url.includes("/campaigns")) return json({ items: [], next_cursor: null });
    if (url.includes("/content")) return json({ items: [], next_cursor: null });
    if (url.includes("/leads")) return json({ items: [], next_cursor: null });
    if (url.includes("/publications")) return json([]);
    if (url.includes("/channels")) return json([]);
    if (url.includes("/social/summary")) return json({ engagement_new: 0, posts_7d: 0, scheduled: 0, failed_7d: 0 });
    if (url.includes("/agent-run-stats")) return json([]);
    if (url.includes("/agent-runs")) {
      return json([{ id: "r1", agent_key: "research.market", status: "blocked", error_code: "gateway_policy_blocked", product_id: "p1", product_name: "MailBridge", step_count: 0, created_at: "2026-12-20T10:00:00Z", started_at: null, finished_at: null, asset_ids: [] }]);
    }
    return new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } });
  }));
}

function renderDashboard() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={["/"]}>
          <Probe />
          <Routes>
            <Route path="/" element={<CoreDashboard />} />
            <Route path="*" element={<p>elsewhere</p>} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe("CoreDashboard", () => {
  beforeEach(() => {
    stubApi();
    // Reduced motion on: numbers render final values immediately and the root carries the class.
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce"), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("shows real values, module links and the reduced-motion class", async () => {
    renderDashboard();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/Good (morning|afternoon|evening), Victor/);
    expect(screen.getByText("Your autonomous marketing workspace")).toBeInTheDocument();
    expect(screen.getByTestId("core-dashboard")).toHaveClass("is-reduced");
    const products = await screen.findByRole("link", { name: "Products (1)" });
    expect(products).toHaveAttribute("href", "/products");
    expect(await screen.findByRole("link", { name: "Campaigns (0)" })).toHaveAttribute("href", "/campaigns");
    expect(screen.getByRole("link", { name: "Audience (0 leads)" })).toHaveAttribute("href", "/leads");
    expect(screen.getByRole("link", { name: "Content (0 pending)" })).toHaveAttribute("href", "/content");
    const research = await screen.findByRole("link", { name: "Research, Blocked" });
    expect(research).toHaveAttribute("href", "/market-intelligence");
    expect(research).toHaveClass("is-warn");
  });

  it("explains the latest blocked run and derives next steps and the inbox line", async () => {
    renderDashboard();
    const activity = await screen.findByRole("complementary");
    expect(await within(activity).findByText("Blocked")).toBeInTheDocument();
    expect(within(activity).getByText(/Research market/)).toHaveTextContent("MailBridge");
    expect(within(activity).getByText(/No AI brain allowed for this task/)).toBeInTheDocument();
    await waitFor(() => expect(within(activity).getByRole("link", { name: /Connect AI provider\s*\(to do\)/ })).toHaveAttribute("href", "/settings/connections"));
    expect(within(activity).getByRole("link", { name: /Create a campaign/ })).toHaveAttribute("href", "/campaigns?new=1");
    expect(await within(activity).findByText("All caught up.")).toBeInTheDocument();
    expect(await screen.findByText("No spend cap set.")).toBeInTheDocument();
    expect(screen.getByText("$0")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Approvals/ })).toHaveAttribute("href", "/content?status=in_review");
    expect(screen.getByRole("link", { name: /Settings/ })).toHaveAttribute("href", "/settings");
  });

  it("launches intents from the command bar", async () => {
    const user = userEvent.setup();
    renderDashboard();
    await user.type(screen.getByRole("textbox", { name: "Tell AURA what to do" }), "write a post about spring sale{Enter}");
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/content?new=1&goal=a%20post%20about%20spring%20sale"));
  });

  it("focuses the command bar with the slash key", async () => {
    const user = userEvent.setup();
    renderDashboard();
    await user.keyboard("/");
    expect(screen.getByRole("textbox", { name: "Tell AURA what to do" })).toHaveFocus();
  });
});
