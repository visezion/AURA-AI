import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setCsrfToken } from "../api/client";
import { ToastProvider } from "../components/Toast";
import { AccessTokensSettings } from "../features/settings/AccessTokensSettings";
import { accessTokenError, DEFAULT_SCOPES, SCOPES } from "../features/settings/accessTokensApi";

let role = "operator";
vi.mock("../tenancy/TenancyProvider", () => ({
  useScope: () => ({ tenantId: "t1", workspaceId: "w1", tenantName: "Org", workspaceName: "Main", role }),
}));

const RAW = `aura_pat_${"a".repeat(32)}_${"B".repeat(43)}`;
const ROW = {
  id: "tok1", name: "Claude Code", role: "operator", scopes: ["workspace:read", "content:write"], status: "active",
  expires_at: "2027-01-20T00:00:00Z", created_at: "2026-12-21T00:00:00Z", last_used_at: null, last_used_ip: null, revoked_at: null, created_by_me: true,
};

type Call = { method: string; url: string; body: Record<string, unknown> | null };
function mockApi(rows: unknown[]) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ method, url, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null });
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    if (url.endsWith("/access-tokens") && method === "GET") return json(rows);
    if (url.endsWith("/access-tokens") && method === "POST") return json({ ...ROW, id: "tok2", name: "New one", token: RAW }, 201);
    if (url.includes("/access-tokens/") && method === "DELETE") return new Response(null, { status: 204 });
    return json({}, 404);
  }));
  return calls;
}

function renderPage() {
  setCsrfToken("tok");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><ToastProvider><AccessTokensSettings /></ToastProvider></QueryClientProvider>);
}
afterEach(() => { vi.unstubAllGlobals(); setCsrfToken(""); role = "operator"; });

describe("access token helpers", () => {
  it("defaults to read, draft and research only; approve and publish are explicit and flagged", () => {
    expect(DEFAULT_SCOPES).toEqual(["workspace:read", "content:write", "research:run"]);
    expect(SCOPES.filter((s) => s.sensitive).map((s) => s.value)).toEqual(["content:approve", "publish:schedule"]);
    expect(accessTokenError("role_exceeds_membership", "x")).toMatch(/higher role/);
    expect(accessTokenError("unknown", "fallback")).toBe("fallback");
  });
});

describe("AccessTokensSettings", () => {
  it("lists tokens without any secret and offers revoke for active ones", async () => {
    const calls = mockApi([ROW, { ...ROW, id: "tok0", name: "Old", status: "revoked" }]);
    renderPage();
    expect(await screen.findByText("Claude Code")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Revoke" })).toHaveLength(1);
    expect(screen.getAllByText("workspace:read, content:write")).toHaveLength(2);
    expect(calls[0].url).toContain("/tenants/t1/workspaces/w1/access-tokens");
  });

  it("creates a token with the default scopes and shows the secret once", async () => {
    const calls = mockApi([]);
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: /Create token/ }));
    await user.type(screen.getByLabelText("Name"), "New one");
    expect(screen.getByRole("checkbox", { name: /^Approve content/ })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: /^Schedule publishing/ })).not.toBeChecked();
    await user.click(screen.getAllByRole("button", { name: "Create token" }).at(-1)!);
    const create = calls.find((c) => c.method === "POST")!;
    expect(create.body).toEqual({ name: "New one", role: "operator", scopes: DEFAULT_SCOPES, expires_in_days: 30 });
    expect(await screen.findByText(RAW)).toBeInTheDocument();
    expect(screen.getByText(/only time the token is shown/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "I have saved it" }));
    await waitFor(() => expect(screen.queryByText(RAW)).not.toBeInTheDocument());
  });

  it("caps the role choices at the member's own role and revokes with confirmation", async () => {
    role = "viewer";
    const calls = mockApi([ROW]);
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Create token" }));
    const options = Array.from(screen.getByLabelText("Role").querySelectorAll("option")).map((o) => o.value);
    expect(options).toEqual(["viewer"]);
    expect(screen.queryByRole("checkbox", { name: /^Draft content/ })).not.toBeInTheDocument(); // viewer tokens are read-only
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("button", { name: "Revoke" }));
    await user.click(screen.getAllByRole("button", { name: "Revoke" }).at(-1)!);
    await waitFor(() => expect(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/access-tokens/tok1"))).toBe(true));
  });
});
