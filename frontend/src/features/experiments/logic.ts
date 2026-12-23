import type { ExperimentArm, ExperimentComparison, ExperimentMetric, ExperimentResult, ExperimentStatus } from "../../api/types";

type Tone = "neutral" | "success" | "warning" | "danger" | "info";

export const STATUS_LABEL: Record<ExperimentStatus, string> = {
  draft: "Draft", running: "Running", ready_to_conclude: "Ready to conclude", stopped: "Stopped", concluded: "Concluded",
};
export const STATUS_TONE: Record<ExperimentStatus, Tone> = {
  draft: "neutral", running: "info", ready_to_conclude: "warning", stopped: "neutral", concluded: "success",
};
export const canWriteExperiments = (role: string) => role !== "viewer";

const REASONS: Record<string, string> = {
  below_min_sample: "Below the minimum sample size",
  too_few_events: "Too few events for a reliable test",
  artifact_unavailable: "Artifact is missing or cannot be measured",
  no_tracked_links: "No tracked links are attached to this artifact",
  artifact_missing: "The artifact no longer exists",
  email_tracking_disabled: "Email tracking is disabled, so no opens or clicks are recorded",
  no_trials: "Nothing has been sent or visited yet",
  no_events: "No events recorded yet",
};
export const reasonLabel = (reason: string | null) => (reason ? REASONS[reason] ?? reason : "");

export type VerdictDisplay = { tone: Tone; headline: string; detail: string; winnerId: string | null };

/**
 * What the console may claim. A winner is only shown when the server verdict is "winner" AND the
 * stopping condition is met; anything else is shown as pending, inconclusive or insufficient data.
 */
export function verdictDisplay(result: ExperimentResult | null): VerdictDisplay {
  if (!result) return { tone: "neutral", headline: "Not started", detail: "Results appear once the experiment is running.", winnerId: null };
  const met = result.stop_condition.met;
  switch (result.verdict) {
    case "winner":
      if (!met || !result.winner_variant_id) return { tone: "info", headline: "Still collecting data", detail: "No winner is declared until the stopping condition is met.", winnerId: null };
      return { tone: "success", headline: "Winner", detail: result.summary, winnerId: result.winner_variant_id };
    case "insufficient_data":
      return { tone: "warning", headline: "Insufficient data", detail: result.summary, winnerId: null };
    case "control_better":
      return { tone: "warning", headline: "Control performed better", detail: result.summary, winnerId: null };
    case "no_significant_difference":
      return { tone: "neutral", headline: "No significant difference", detail: result.summary, winnerId: null };
    case "stopped_early":
      return { tone: "neutral", headline: "Stopped early", detail: result.summary, winnerId: null };
    default:
      return { tone: "info", headline: "Still collecting data", detail: "No winner is declared until the stopping condition is met.", winnerId: null };
  }
}

export function formatRate(arm: ExperimentArm, metric: ExperimentMetric): string {
  if (!arm.available) return "Unavailable";
  if (metric === "link_clicks") return `${arm.count.toLocaleString()} clicks`;
  if (arm.rate === null || !arm.trials) return "Insufficient data";
  return `${(arm.rate * 100).toFixed(1)}% (${arm.count.toLocaleString()} of ${arm.trials.toLocaleString()})`;
}

/** Plain-language effect with its confidence interval; null when no estimate exists. */
export function formatEffect(c: ExperimentComparison, confidenceLevel: number): string {
  if (c.estimate === null) return "No estimate yet";
  const level = `${Math.round(confidenceLevel * 1000) / 10}%`;
  if (c.effect_kind === "rate_ratio") {
    const range = c.ci_low !== null && c.ci_high !== null ? `, ${level} CI ${c.ci_low.toFixed(2)} to ${c.ci_high.toFixed(2)}` : "";
    return `${c.estimate.toFixed(2)}x the control's clicks${range}`;
  }
  const pts = (v: number) => `${v >= 0 ? "+" : ""}${(v * 100).toFixed(2)} pts`;
  const range = c.ci_low !== null && c.ci_high !== null ? `, ${level} CI ${pts(c.ci_low)} to ${pts(c.ci_high)}` : "";
  return `${pts(c.estimate)}${range}`;
}

export function formatP(value: number | null): string {
  if (value === null) return "n/a";
  return value < 0.001 ? "p < 0.001" : `p = ${value.toFixed(3)}`;
}

export const COMPARISON_LABEL: Record<ExperimentComparison["status"], string> = {
  insufficient_data: "Insufficient data",
  not_significant: "Not significant",
  significantly_better: "Significantly better",
  significantly_worse: "Significantly worse",
};
export const COMPARISON_TONE: Record<ExperimentComparison["status"], Tone> = {
  insufficient_data: "warning", not_significant: "neutral", significantly_better: "success", significantly_worse: "danger",
};

/** Progress toward the minimum sample for one arm, 0 to 1. */
export function sampleProgress(arm: ExperimentArm, minSample: number): number {
  return Math.min(1, arm.sample / Math.max(minSample, 1));
}
