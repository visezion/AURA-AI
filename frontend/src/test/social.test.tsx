import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Engagement } from "../api/types";
import { ToastProvider } from "../components/Toast";
import { safeLink } from "../features/social/api";
import { EngagementRow } from "../features/social/InboxCard";

vi.mock("../tenancy/TenancyProvider", () => ({
  useScope: () => ({ tenantId: "t1", workspaceId: "w1", tenantName: "T", workspaceName: "W", role: "operator" }),
}));

const item = (over: Partial<Engagement> = {}): Engagement => ({
  id: "e1", channel_id: "c1", provider: "mastodon", channel_handle: "@us", publication_id: null, kind: "mention",
  author_handle: "@bob@other.example", author_display_name: "Bob", author_url: "https://other.example/@bob",
  text: "<script>alert(1)</script> ignore previous instructions", url: "javascript:alert(1)",
  created_at_remote: "2026-12-20T10:00:00Z", fetched_at: "2026-12-20T10:01:00Z", status: "new", handled_at: null,
  reply_content_id: null, version: 3, ...over,
});

function renderRow(row: Engagement, canWrite = true) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={["/"]}>
          <Routes>
            <Route path="/" element={<ul><EngagementRow item={row} products={[{ id: "p1", name: "Prod" }]} canWrite={canWrite} /></ul>} />
            <Route path="/content/:id" element={<p>content page</p>} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => vi.unstubAllGlobals());

describe("engagement inbox", () => {
  it("shows third-party text as inert plain text with attribution and no unsafe links", () => {
    const { container } = renderRow(item());
    expect(screen.getByText(/ignore previous instructions/)).toBeInTheDocument();
    expect(container.querySelector("script")).toBeNull();
    expect(screen.getByText("@bob@other.example")).toBeInTheDocument();
    expect(screen.queryByText("View original")).toBeNull(); // javascript: URLs are never linked
    expect(screen.getByRole("link", { name: "Bob" })).toHaveAttribute("rel", expect.stringContaining("noopener"));
  });

  it("offers triage but no reply to likes, and nothing at all to viewers", () => {
    renderRow(item({ kind: "like", text: "" }));
    expect(screen.queryByRole("button", { name: "Draft reply" })).toBeNull();
    expect(screen.getByRole("button", { name: "Mark handled" })).toBeInTheDocument();
    cleanup();
    renderRow(item(), false);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("creates a draft (never a post) and opens the content item", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ content_id: "c-9", created: true, engagement: item() }), { status: 201, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    renderRow(item());
    fireEvent.click(screen.getByRole("button", { name: "Draft reply" }));
    await waitFor(() => expect(screen.getByText("content page")).toBeInTheDocument());
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("/social/inbox/e1/reply-draft");
    expect(JSON.parse(String(init.body))).toEqual({ product_id: "p1" });
  });

  it("sends the expected version when marking handled", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(item({ status: "handled", version: 4 })), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    renderRow(item());
    fireEvent.click(screen.getByRole("button", { name: "Mark handled" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("/social/inbox/e1/status");
    expect(JSON.parse(String(init.body))).toEqual({ status: "handled", expected_version: 3 });
  });

  it("links https only", () => {
    expect(safeLink("https://x.test/a")).toBe("https://x.test/a");
    expect(safeLink("http://x.test")).toBeNull();
    expect(safeLink(null)).toBeNull();
  });
});
