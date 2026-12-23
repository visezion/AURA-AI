import { useState, type ReactNode } from "react";
import { Badge, Card, EmptyState, ErrorState, Notice, SegmentedControl, Skeleton } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import { agentLabel } from "./api";
import {
  formatCost, formatPercent, formatRateDelta, formatSeconds, NOT_RECORDED, useAgentPerformance,
  type AgentScorecard, type PerformanceDays,
} from "./performanceApi";

function Metric({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  const missing = value === NOT_RECORDED;
  return (
    <div className="stat">
      <span className="stat-label">{label}</span>
      <span className={`stat-value${missing ? " muted" : ""}`}>{value}</span>
      {hint ? <span className="muted small">{hint}</span> : null}
    </div>
  );
}

const count = (n: number) => n.toLocaleString();

function Scorecard({ card, days }: { card: AgentScorecard; days: number }) {
  const { trend } = card;
  const c = card.consumption;
  const trendHint = `${formatRateDelta(trend.completion_rate.delta)} vs previous ${days} days`;
  return (
    <Card title={<>{agentLabel(card.agent_key)} <span className="muted small">({card.agent_key})</span></>}>
      <div className="stats">
        <Metric label="Task completion" value={formatPercent(card.completion_rate)} hint={card.finished > 0 ? `${card.succeeded} of ${card.finished} finished runs. ${trendHint}` : "No finished runs yet"} />
        <Metric label="Failed" value={formatPercent(card.failure_rate)} hint={`${card.failed} runs`} />
        <Metric label="Blocked" value={formatPercent(card.blocked_rate)} hint={`${card.blocked} runs`} />
        <Metric label="Median run time" value={formatSeconds(card.median_seconds)} hint={`p90 ${formatSeconds(card.p90_seconds)}`} />
        <Metric label="Average steps" value={card.avg_steps === null ? NOT_RECORDED : card.avg_steps.toFixed(1)} hint={`${card.runs} runs${card.in_progress > 0 ? `, ${card.in_progress} in progress` : ""}`} />
        <Metric label="Tokens used" value={c ? count(c.input_tokens + c.output_tokens) : NOT_RECORDED} hint={c ? `${count(c.input_tokens)} in, ${count(c.output_tokens)} out` : undefined} />
        <Metric label="Cost" value={c ? formatCost(c) : NOT_RECORDED} hint={c && c.requests_without_cost > 0 ? `${c.requests_without_cost} requests without a cost` : undefined} />
        <Metric label="Content QA" value={card.qa ? `${card.qa.passed} pass, ${card.qa.warned} warn, ${card.qa.failed} fail` : NOT_RECORDED} hint={card.qa && card.qa.top_reasons.length > 0 ? `Most flagged: ${card.qa.top_reasons.map((r) => `${r.key} (${r.count})`).join(", ")}` : undefined} />
        <Metric label="Human review" value={card.human ? `${card.human.approved} approved, ${card.human.rejected} rejected` : NOT_RECORDED} hint={card.human ? `${card.human.awaiting_decision} awaiting a decision` : undefined} />
        <Metric label="Published" value={card.downstream ? count(card.downstream.published_assets) : NOT_RECORDED} />
        <Metric label="Tracked clicks" value={card.downstream && card.downstream.tracked_clicks !== null ? count(card.downstream.tracked_clicks) : NOT_RECORDED} hint={card.downstream && card.downstream.tracked_clicks === null ? "No tracked link on its publications" : undefined} />
      </div>
      {card.top_error_codes.length > 0 && (
        <p className="small"><strong>Top error codes:</strong> {card.top_error_codes.map((e) => `${e.key} (${e.count})`).join(", ")}</p>
      )}
      {c && c.mix.length > 0 && (
        <p className="small muted">Models used: {c.mix.map((m) => `${m.connector_type ?? "unknown provider"} / ${m.model ?? "unknown model"} (${m.requests})`).join(", ")}</p>
      )}
      <p className="small muted">{trend.runs_delta === 0 ? "Same number of runs" : `${Math.abs(trend.runs_delta)} ${trend.runs_delta > 0 ? "more" : "fewer"} runs`} than the previous {days} days ({trend.previous_runs}).</p>
      {card.suggestions.length > 0 ? (
        <section aria-label={`Improvement suggestions for ${card.agent_key}`}>
          <h3>Improvement suggestions</h3>
          <ul className="plain">
            {card.suggestions.map((s) => (
              <li key={s.id}><Badge tone={s.severity === "attention" ? "warning" : "info"}>{s.severity === "attention" ? "Needs attention" : "Worth a look"}</Badge> {s.text}</li>
            ))}
          </ul>
          <p className="small muted">Suggestions are advisory. Nothing changes until a person changes it.</p>
        </section>
      ) : <p className="small muted">No suggestions: nothing in the recorded data stands out.</p>}
    </Card>
  );
}

/** Settings > AI workforce: per-agent scorecards computed only from recorded runs, QA and approvals. */
export function AiWorkforceSettings() {
  const scope = useScope();
  const [days, setDays] = useState<PerformanceDays>(30);
  const perf = useAgentPerformance(scope, days);
  return (
    <>
      <Card
        title="AI workforce"
        actions={<SegmentedControl label="Period" value={String(days) as "7" | "30" | "90"} onChange={(v) => setDays(Number(v) as PerformanceDays)} options={[{ value: "7", label: "7 days" }, { value: "30", label: "30 days" }, { value: "90", label: "90 days" }]} />}
      >
        <p className="muted">How each AI agent performed in this workspace, from recorded runs only. Anything that was not recorded says "{NOT_RECORDED}" instead of showing a guess.</p>
        <Notice tone="info">Suggestions are observations for you to act on. They never change policy, credentials, billing, model routing or prompts by themselves.</Notice>
      </Card>
      {perf.isPending ? <Skeleton lines={6} label="Loading agent performance" /> : perf.isError ? (
        <ErrorState error={perf.error} onRetry={() => void perf.refetch()} title="Could not load agent performance" />
      ) : perf.data.agents.length === 0 ? (
        <EmptyState title="No agent runs in this period">Scorecards appear here after an agent has run in the last {days} days.</EmptyState>
      ) : perf.data.agents.map((card) => <Scorecard key={card.agent_key} card={card} days={days} />)}
    </>
  );
}
