import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import type { GrowthMetric, GrowthRate, GrowthSummary } from "../api/types";
import { GrowthView, metricText, visibleRates } from "../features/analytics/GrowthPage";

const base: Omit<GrowthMetric, "key" | "label" | "group"> = { status: "ok", value: 0, unit: "count", source: "test", basis: "period", period_from: "2026-12-01", period_to: "2026-12-30", scope: "product", note: null, how_to: null, certain: null };
const m = (key: string, group: GrowthMetric["group"], over: Partial<GrowthMetric> = {}): GrowthMetric => ({ ...base, key, label: key, group, ...over });
const rate = (key: string, over: Partial<GrowthRate> = {}): GrowthRate => ({ key, label: key, numerator_key: "n", denominator_key: "d", status: "ok", value: 0.25, reason: null, note: "note", ...over });

const DATA: GrowthSummary = {
  product_id: null, period_from: "2026-12-01", period_to: "2026-12-30", generated_at: "2026-12-30T00:00:00Z", notes: [], channels: [],
  metrics: [
    m("website_visitors", "acquisition", { label: "Website visitors", value: 1234 }),
    m("tracked_link_clicks", "acquisition", { label: "Tracked-link clicks", status: "not_tracked", value: null, how_to: "Create a tracked link." }),
    m("leads", "funnel", { label: "Leads", value: 4 }),
    m("revenue", "revenue", { label: "Revenue", status: "not_tracked", value: null, unit: "usd", how_to: "Not recorded: leads carry no deal value." }),
    m("ai_cost_estimate_usd", "ai", { label: "AI cost estimate", value: 0.012, unit: "usd", certain: false }),
    m("ai_requests", "ai", { label: "AI requests", value: 0 }),
  ],
  rates: [rate("signup_rate", { label: "Visitors to signups", status: "unavailable", value: null, reason: "denominator_zero" }), rate("win_rate", { label: "Leads won" })],
};

function renderView(data: GrowthSummary) {
  return render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><GrowthView data={data} filtered={false} /></MemoryRouter></QueryClientProvider>);
}

describe("growth summary honesty", () => {
  it("formats missing sources as text, never as zero", () => {
    expect(metricText(m("a", "funnel", { status: "not_tracked", value: null }))).toBe("Not tracked");
    expect(metricText(m("a", "funnel", { status: "unavailable", value: null }))).toBe("Unavailable");
    expect(metricText(m("a", "funnel", { value: 0 }))).toBe("0");
    expect(metricText(m("a", "ai", { value: 0.012, unit: "usd", certain: false }))).toBe("~$0.0120");
  });
  it("hides rates whose denominator is zero or whose source is untracked", () => {
    expect(visibleRates(DATA.rates).map((r) => r.key)).toEqual(["win_rate"]);
    expect(visibleRates([rate("x", { status: "unavailable", value: null, reason: "source_not_tracked" })])).toEqual([]);
  });
  it("renders unavailable metrics as Not tracked with a how-to, and real zeros as 0", () => {
    renderView(DATA);
    const clicks = document.querySelector('[data-metric="tracked_link_clicks"]') as HTMLElement;
    expect(within(clicks).getByText("Not tracked")).toBeInTheDocument();
    expect(within(clicks).getByText("Create a tracked link.")).toBeInTheDocument();
    expect(within(clicks).queryByText("0")).toBeNull();
    const revenue = document.querySelector('[data-metric="revenue"]') as HTMLElement;
    expect(within(revenue).getByText("Not tracked")).toBeInTheDocument();
    expect(within(document.querySelector('[data-metric="ai_requests"]') as HTMLElement).getByText("0")).toBeInTheDocument();
    expect(within(document.querySelector('[data-metric="website_visitors"]') as HTMLElement).getByText("1,234")).toBeInTheDocument();
    expect(screen.getByText("Estimate, not exact")).toBeInTheDocument();
  });
  it("shows only rates with a real denominator", () => {
    renderView(DATA);
    expect(screen.getByText("Leads won")).toBeInTheDocument();
    expect(screen.getByText("25.0%")).toBeInTheDocument();
    expect(screen.queryByText("Visitors to signups")).toBeNull();
  });
  it("explains when no rate can be computed yet", () => {
    renderView({ ...DATA, rates: [rate("signup_rate", { status: "unavailable", value: null, reason: "denominator_zero" })] });
    expect(screen.getByText(/Conversion rates appear once both sides/)).toBeInTheDocument();
  });
});
