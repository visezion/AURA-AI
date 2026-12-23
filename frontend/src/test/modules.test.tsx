import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UsageBar, BarSeries } from "../components/charts";
import { Tabs } from "../components/Tabs";
import { AnnouncementBanner } from "../features/announcements/AnnouncementBanner";
import { rangeDays } from "../features/analytics/api";
import { FindingBody, KeywordsTable } from "../features/research/ResearchViews";
import { safeRedirect } from "../features/settings/billingApi";
import { ApiError, errorMessage } from "../api/client";

afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });

const finding = {
  id: "f1", run_id: "r1", kind: "competitor" as const, title: "<b>Rival</b> pricing", summary: "<img src=x onerror=alert(1)> cheap", details: { pricing: "unknown", features: ["a", "b"] },
  confidence: "low", inferred_from_product_knowledge: true, created_at: "2026-12-01T00:00:00Z",
  sources: [{ url: "https://example.com/p", title: "Pricing page", retrieved_at: "2026-12-01T00:00:00Z", quote: null }, { url: "javascript:alert(1)", title: "Bad", retrieved_at: "2026-12-01T00:00:00Z", quote: null }],
};

describe("research rendering", () => {
  it("renders untrusted finding text as text, labels inference and hardens source links", () => {
    const { container } = render(<FindingBody finding={finding} />);
    expect(screen.getByText("<b>Rival</b> pricing")).toBeInTheDocument();
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("Inferred from product knowledge")).toBeInTheDocument();
    expect(screen.getByText("low confidence")).toBeInTheDocument();
    const link = screen.getByRole("link", { name: /Pricing page/ });
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(link).toHaveAttribute("target", "_blank");
    expect(screen.queryByRole("link", { name: /Bad/ })).toBeNull();
  });

  it("states that search volume is not available instead of inventing it", () => {
    render(<KeywordsTable keywords={[{ id: "k", run_id: "r", keyword: "email tools", intent: "commercial", rationale: "buyers compare", source_urls: [], search_volume: null, created_at: "2026-12-01T00:00:00Z" }]} />);
    expect(screen.getByText("Not available")).toBeInTheDocument();
  });
});

describe("shared components", () => {
  it("moves between tabs with the arrow keys", async () => {
    const onChange = vi.fn();
    render(<Tabs label="t" value="a" onChange={onChange} tabs={[{ key: "a", label: "A" }, { key: "b", label: "B" }]}><p>panel</p></Tabs>);
    const first = screen.getByRole("tab", { name: "A" });
    first.focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(onChange).toHaveBeenCalledWith("b");
    expect(first).toHaveAttribute("aria-selected", "true");
  });

  it("exposes usage as a progressbar with a text value", () => {
    render(<UsageBar label="Emails" used={80} limit={100} unlimited={false} />);
    const bar = screen.getByRole("progressbar", { name: "Emails" });
    expect(bar).toHaveAttribute("aria-valuenow", "80");
    expect(bar).toHaveAttribute("aria-valuetext", "80 of 100");
  });

  it("gives bar series a text alternative and a data table", () => {
    render(<BarSeries title="Pageviews" valueLabel="pageviews" points={[{ label: "2026-12-01", value: 3 }, { label: "2026-12-02", value: 5 }]} />);
    expect(screen.getByRole("img", { name: /8 pageviews over 2 days, peak 5 on 2026-12-02/ })).toBeInTheDocument();
  });
});

describe("helpers", () => {
  it("only follows https billing redirects", () => {
    expect(safeRedirect("https://checkout.example.com/s/1")).toBe("https://checkout.example.com/s/1");
    expect(safeRedirect("http://evil.example.com")).toBeNull();
    expect(safeRedirect("javascript:alert(1)")).toBeNull();
  });
  it("builds an inclusive day range", () => {
    const r = rangeDays(7);
    const days = (new Date(r.to).getTime() - new Date(r.from).getTime()) / 86_400_000;
    expect(days).toBe(6);
  });
  it("explains campaign and billing errors in plain language", () => {
    expect(errorMessage(new ApiError(404, "billing_disabled"))).toBe("Billing is not enabled on this deployment.");
    expect(errorMessage(new ApiError(422, "no_cadence"))).toMatch(/cadence/);
  });
  it("explains email, publishing and analytics backend codes", () => {
    expect(errorMessage(new ApiError(409, "publication_not_cancellable"))).toMatch(/no longer be cancelled/);
    expect(errorMessage(new ApiError(409, "consent_version_immutable"))).toMatch(/new version/);
    expect(errorMessage(new ApiError(409, "channel_not_active"))).toMatch(/not active/);
  });
});

describe("announcement banner", () => {
  it("shows active announcements as text and remembers dismissal", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify([{ id: "a1", title: "Maintenance <i>tonight</i>", body: "Brief downtime", severity: "warning", starts_at: "2026-12-01T00:00:00Z", ends_at: null }]), { status: 200, headers: { "Content-Type": "application/json" } }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><AnnouncementBanner /></QueryClientProvider>);
    expect(await screen.findByText("Maintenance <i>tonight</i>")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Dismiss announcement/ }));
    await waitFor(() => expect(screen.queryByText("Brief downtime")).toBeNull());
    expect(JSON.parse(localStorage.getItem("aura.dismissed-announcements") ?? "[]")).toEqual(["a1"]);
  });
});
