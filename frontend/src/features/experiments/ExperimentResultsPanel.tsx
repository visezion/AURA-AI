import type { Experiment, ExperimentResult } from "../../api/types";
import { UsageBar } from "../../components/charts";
import { Badge, Card, Notice } from "../../components/ui";
import { COMPARISON_LABEL, COMPARISON_TONE, formatEffect, formatP, formatRate, reasonLabel, verdictDisplay } from "./logic";

/** Live or frozen results. Never shows a winner unless the server verdict says so and the stopping condition is met. */
export function ExperimentResultsPanel({ experiment, result, frozen }: { experiment: Experiment; result: ExperimentResult | null; frozen: boolean }) {
  const verdict = verdictDisplay(result);
  const names = new Map(experiment.variants.map((v) => [v.id, v.name]));
  return (
    <Card title="Results" className="experiment-results">
      <div role="status" aria-live="polite">
        <Badge tone={verdict.tone}>{verdict.headline}</Badge>
        {verdict.winnerId && <strong> {names.get(verdict.winnerId) ?? "Winner"}</strong>}
        <p className="muted">{verdict.detail}</p>
      </div>
      {!result ? null : (
        <>
          <p className="muted small">
            {frozen ? "Frozen at the stopping point; later events do not change this result." : "Live preview from recorded events; not a decision until the stopping condition is met."}
            {" "}Counted {result.window_start ? new Date(result.window_start).toLocaleString() : "?"} to {result.window_end ? new Date(result.window_end).toLocaleString() : "?"}.
          </p>
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Variant results</caption>
              <thead><tr><th>Variant</th><th>Observed</th><th>Sample</th><th>Versus control</th></tr></thead>
              <tbody>
                {result.arms.map((arm) => {
                  const comparison = result.comparisons.find((c) => c.variant_id === arm.variant_id);
                  return (
                    <tr key={arm.variant_id}>
                      <td><strong>{arm.name}</strong>{arm.is_control && <> <Badge>Control</Badge></>}</td>
                      <td>{formatRate(arm, result.metric)}{arm.note && <div className="muted small">{reasonLabel(arm.note)}</div>}</td>
                      <td style={{ minWidth: "11rem" }}>
                        <UsageBar label={`${arm.name} sample`} used={Math.min(arm.sample, result.min_sample)} limit={result.min_sample} unlimited={false} unit="needed" />
                        {!arm.sample_ok && <span className="muted small">Insufficient data ({arm.sample.toLocaleString()} of {result.min_sample.toLocaleString()})</span>}
                      </td>
                      <td>
                        {arm.is_control || !comparison ? <span className="muted">Baseline</span> : (
                          <>
                            <Badge tone={COMPARISON_TONE[comparison.status]}>{COMPARISON_LABEL[comparison.status]}</Badge>
                            {comparison.status === "insufficient_data" ? (
                              <div className="muted small">{reasonLabel(comparison.reason)}</div>
                            ) : (
                              <div className="small">{formatEffect(comparison, result.confidence_level)}; {formatP(comparison.p_value)} (threshold {result.adjusted_alpha.toFixed(4)})</div>
                            )}
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <details>
            <summary>Method and assumptions</summary>
            <p className="small">{result.method} Significance threshold alpha = {result.alpha}; stop rule: {result.stop_rule === "end_date" ? "end date" : "minimum sample (end date always applies)"}.</p>
            <ul className="small">{result.assumptions.map((a) => <li key={a}>{a}</li>)}</ul>
          </details>
        </>
      )}
      {experiment.status === "running" && !result?.stop_condition.met && (
        <Notice tone="info">The experiment is still running. A winner can only be declared once the end date is reached{experiment.stop_rule === "min_sample" ? " or every variant reaches the minimum sample" : ""}.</Notice>
      )}
    </Card>
  );
}
