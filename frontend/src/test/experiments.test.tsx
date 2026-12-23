import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { Experiment, ExperimentResult } from "../api/types";
import { ExperimentResultsPanel } from "../features/experiments/ExperimentResultsPanel";
import { formatEffect, formatP, formatRate, verdictDisplay } from "../features/experiments/logic";

const experiment: Experiment = {
  id: "e1", tenant_id: "t", workspace_id: "w", product_id: null, name: "Subject test", hypothesis: "A shorter subject lifts clicks",
  metric: "email_click_rate", goal_name: null, alpha: 0.05, min_sample: 100, stop_rule: "end_date",
  starts_at: "2026-12-01T00:00:00Z", ends_at: "2026-12-15T00:00:00Z", status: "running", origin: "human", started_at: "2026-12-01T00:00:00Z",
  ready_at: null, ready_reason: null, stopped_at: null, concluded_at: null, conclusion_decision: null, conclusion_variant_id: null, conclusion_note: null,
  concluded_by: null, version: 2, created_by: "u", created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z",
  variants: [
    { id: "a", name: "Control", is_control: true, artifact_kind: "email_campaign", artifact_id: "ca", artifact_label: "Campaign A", position: 0 },
    { id: "b", name: "Short subject", is_control: false, artifact_kind: "email_campaign", artifact_id: "cb", artifact_label: "Campaign B", position: 1 },
  ],
};

function result(overrides: Partial<ExperimentResult> = {}): ExperimentResult {
  return {
    metric: "email_click_rate", method: "Pooled two-proportion z-test vs control (difference in rates); two-sided, Bonferroni-adjusted across 1 comparison(s).",
    alpha: 0.05, adjusted_alpha: 0.05, confidence_level: 0.95, min_sample: 100, stop_rule: "end_date", stop_condition: { met: false, reason: null },
    arms: [
      { variant_id: "a", name: "Control", is_control: true, count: 50, trials: 1000, rate: 0.05, sample: 1000, sample_ok: true, available: true, note: null },
      { variant_id: "b", name: "Short subject", is_control: false, count: 100, trials: 1000, rate: 0.1, sample: 1000, sample_ok: true, available: true, note: null },
    ],
    comparisons: [{ variant_id: "b", effect_kind: "rate_difference", estimate: 0.05, ci_low: 0.03, ci_high: 0.07, z: 4, p_value: 0.00006, status: "significantly_better", reason: null }],
    verdict: "in_progress", winner_variant_id: null, summary: "Still collecting data.", assumptions: ["Requires email tracking to be enabled."],
    window_start: "2026-12-01T00:00:00Z", window_end: "2026-12-10T00:00:00Z", computed_at: "2026-12-10T00:00:00Z", ...overrides,
  };
}

describe("experiment verdict display", () => {
  it("never shows a winner before the stopping condition is met, even when significant", () => {
    const shown = verdictDisplay(result({ verdict: "winner", winner_variant_id: "b" }));
    expect(shown.winnerId).toBeNull();
    expect(shown.headline).toBe("Still collecting data");
    expect(verdictDisplay(result()).winnerId).toBeNull();
  });

  it("shows the winner only for a winner verdict with the stopping condition met", () => {
    const shown = verdictDisplay(result({ verdict: "winner", winner_variant_id: "b", stop_condition: { met: true, reason: "end_date_reached" }, summary: "Short subject beat the control." }));
    expect(shown).toMatchObject({ headline: "Winner", winnerId: "b", tone: "success" });
  });

  it("maps insufficient data, early stops and null results plainly", () => {
    expect(verdictDisplay(result({ verdict: "insufficient_data", stop_condition: { met: true, reason: "end_date_reached" } })).headline).toBe("Insufficient data");
    expect(verdictDisplay(result({ verdict: "stopped_early" })).headline).toBe("Stopped early");
    expect(verdictDisplay(result({ verdict: "control_better" })).winnerId).toBeNull();
    expect(verdictDisplay(null).headline).toBe("Not started");
  });
});

describe("experiment results panel", () => {
  it("states insufficient data per variant instead of inventing numbers", () => {
    const thin = result({
      verdict: "insufficient_data", stop_condition: { met: true, reason: "end_date_reached" }, summary: "Insufficient data: below the minimum sample.",
      arms: [
        { variant_id: "a", name: "Control", is_control: true, count: 2, trials: 40, rate: 0.05, sample: 40, sample_ok: false, available: true, note: null },
        { variant_id: "b", name: "Short subject", is_control: false, count: 0, trials: 0, rate: null, sample: 0, sample_ok: false, available: false, note: "email_tracking_disabled" },
      ],
      comparisons: [{ variant_id: "b", effect_kind: "rate_difference", estimate: null, ci_low: null, ci_high: null, z: null, p_value: null, status: "insufficient_data", reason: "artifact_unavailable" }],
    });
    render(<ExperimentResultsPanel experiment={{ ...experiment, status: "ready_to_conclude" }} result={thin} frozen />);
    expect(screen.getAllByText("Insufficient data").length).toBeGreaterThan(0);
    expect(screen.getByText("Insufficient data (40 of 100)")).toBeInTheDocument();
    expect(screen.getByText("Email tracking is disabled, so no opens or clicks are recorded")).toBeInTheDocument();
    expect(screen.getByText("Unavailable")).toBeInTheDocument();
    expect(screen.queryByText("Winner")).toBeNull();
    expect(screen.getByText(/Frozen at the stopping point/)).toBeInTheDocument();
  });

  it("labels a live significant lead as a preview, not a decision", () => {
    render(<ExperimentResultsPanel experiment={experiment} result={result()} frozen={false} />);
    expect(screen.getByText("Still collecting data")).toBeInTheDocument();
    expect(screen.queryByText("Winner")).toBeNull();
    expect(screen.getByText(/not a decision until the stopping condition is met/)).toBeInTheDocument();
    expect(screen.getByText("Significantly better")).toBeInTheDocument();
    expect(screen.getByText(/A winner can only be declared once the end date is reached/)).toBeInTheDocument();
  });

  it("shows the winner with its confidence interval once decided", () => {
    const decided = result({ verdict: "winner", winner_variant_id: "b", stop_condition: { met: true, reason: "end_date_reached" }, summary: "Short subject beat the control with statistical significance." });
    render(<ExperimentResultsPanel experiment={{ ...experiment, status: "ready_to_conclude" }} result={decided} frozen />);
    expect(screen.getByText("Winner")).toBeInTheDocument();
    expect(screen.getAllByText("Short subject").length).toBeGreaterThan(0);
    expect(screen.getByText(/95% CI \+3.00 pts to \+7.00 pts/)).toBeInTheDocument();
  });

  it("renders before any data exists", () => {
    render(<ExperimentResultsPanel experiment={{ ...experiment, status: "draft" }} result={null} frozen={false} />);
    expect(screen.getByText("Not started")).toBeInTheDocument();
  });
});

describe("experiment formatting", () => {
  it("formats rates, effects and p-values", () => {
    const arm = result().arms[0];
    expect(formatRate(arm, "email_click_rate")).toBe("5.0% (50 of 1,000)");
    expect(formatRate({ ...arm, count: 120 }, "link_clicks")).toBe("120 clicks");
    expect(formatRate({ ...arm, trials: 0, rate: null }, "email_click_rate")).toBe("Insufficient data");
    const ratio = formatEffect({ variant_id: "b", effect_kind: "rate_ratio", estimate: 1.3, ci_low: 1.01, ci_high: 1.67, z: 2, p_value: 0.047, status: "not_significant", reason: null }, 0.95);
    expect(ratio).toBe("1.30x the control's clicks, 95% CI 1.01 to 1.67");
    expect(formatP(0.0001)).toBe("p < 0.001");
    expect(formatP(0.0471)).toBe("p = 0.047");
    expect(formatP(null)).toBe("n/a");
  });
});
