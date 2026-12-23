"""Per-agent performance scorecards (workspace scoped, read-only, computed from recorded data).

Every figure comes from rows the platform already stores: ``agent_runs`` (+ ``ai_requests`` through
``agent_runs.gateway_request_ids``), the content QA/approval records of assets an agent created,
and, where a real foreign-key chain exists, publications and tracked-link clicks. A metric with no
recorded basis is ``None`` (the console shows "Not recorded"), never zero or an estimate.

Suggestions are deterministic, rule-based advisory text. They never change policy, credentials,
billing, routing or prompts; nothing here writes.
"""

from collections import defaultdict
from collections.abc import Mapping, Sequence
from datetime import datetime, timedelta
from decimal import Decimal
from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.authentication import IdentityPrincipal
from app.core.authorization import Permission, authorize_membership
from app.core.tenancy import tenant_transaction

# Rule thresholds (documented in AGENT_PERFORMANCE.md). Small samples never trigger a rule.
MIN_FINISHED_FOR_RATES = 5
LOW_COMPLETION_RATE = 0.7
REPEATED_ERROR_MIN = 3
QA_MIN_EVALUATED = 5
QA_FAIL_RATE = 0.3
REJECTION_MIN_DECISIONS = 4
REJECTION_RATE = 0.5
TREND_DROP_POINTS = 0.15
SLOW_P90_SECONDS = 120.0
TOP_ERRORS = 5

Severity = Literal["attention", "info"]


class TopCount(BaseModel):
    key: str
    count: int


class ModelMixEntry(BaseModel):
    connector_type: str | None
    model: str | None
    requests: int


class ConsumptionMetrics(BaseModel):
    requests: int
    input_tokens: int
    output_tokens: int
    cost_estimate_usd: Decimal | None  # None: no linked request recorded a cost
    cost_certain: bool | None  # None when no cost recorded; False if any figure is an estimate
    requests_without_cost: int
    mix: list[ModelMixEntry]


class QaMetrics(BaseModel):
    evaluated: int
    passed: int
    warned: int
    failed: int
    top_reasons: list[TopCount]  # check keys that warned or failed, most frequent first


class HumanMetrics(BaseModel):
    approved: int
    rejected: int
    awaiting_decision: int


class DownstreamMetrics(BaseModel):
    published_assets: int
    tracked_clicks: int | None  # None: no tracked link is attached to those publications


class RateTrend(BaseModel):
    previous: float | None
    delta: float | None  # current minus previous, in rate points (0.1 = ten points)


class Trend(BaseModel):
    previous_runs: int
    runs_delta: int
    completion_rate: RateTrend
    failure_rate: RateTrend
    median_seconds: RateTrend
    tokens: RateTrend


class Suggestion(BaseModel):
    id: str
    agent_key: str
    rule: str
    severity: Severity
    text: str
    evidence: dict[str, Any]


class AgentScorecard(BaseModel):
    agent_key: str
    runs: int
    finished: int
    succeeded: int
    failed: int
    blocked: int
    cancelled: int
    in_progress: int
    completion_rate: float | None
    failure_rate: float | None
    blocked_rate: float | None
    top_error_codes: list[TopCount]
    median_seconds: float | None
    p90_seconds: float | None
    avg_steps: float | None
    consumption: ConsumptionMetrics | None
    qa: QaMetrics | None  # None: this agent created no assets in the period
    human: HumanMetrics | None
    downstream: DownstreamMetrics | None
    trend: Trend
    suggestions: list[Suggestion]


class AgentPerformance(BaseModel):
    days: int
    product_id: UUID | None
    period_start: datetime
    period_end: datetime
    agents: list[AgentScorecard]


# ------------------------------------------------------------------------------ metric math
def rate(numerator: int, denominator: int) -> float | None:
    return round(numerator / denominator, 4) if denominator > 0 else None


def delta(current: float | None, previous: float | None) -> float | None:
    if current is None or previous is None:
        return None
    return round(current - previous, 4)


def percentile(values: Sequence[float], fraction: float) -> float | None:
    """Linear-interpolated percentile (matches PostgreSQL percentile_cont)."""
    if not values:
        return None
    ordered = sorted(values)
    position = (len(ordered) - 1) * fraction
    low = int(position)
    high = min(low + 1, len(ordered) - 1)
    return round(ordered[low] + (ordered[high] - ordered[low]) * (position - low), 3)


def _rate_trend(current: float | None, previous: float | None) -> RateTrend:
    return RateTrend(previous=previous, delta=delta(current, previous))


def build_trend(current: Mapping[str, Any], previous: Mapping[str, Any] | None) -> Trend:
    prev = previous or {}
    prev_finished = prev.get("finished", 0)
    prev_completion = rate(prev.get("succeeded", 0), prev_finished)
    prev_failure = rate(prev.get("failed", 0), prev_finished)
    finished = current["finished"]
    return Trend(
        previous_runs=prev.get("runs", 0),
        runs_delta=current["runs"] - prev.get("runs", 0),
        completion_rate=_rate_trend(rate(current["succeeded"], finished), prev_completion),
        failure_rate=_rate_trend(rate(current["failed"], finished), prev_failure),
        median_seconds=_rate_trend(current.get("median_seconds"), prev.get("median_seconds")),
        tokens=_rate_trend(current.get("tokens"), prev.get("tokens")),
    )


# ------------------------------------------------------------------------------ suggestions
_ERROR_ADVICE: tuple[tuple[str, str], ...] = (
    ("context_window", "raise the model context window or switch to a model with a larger one"),
    ("max_output_tokens", "lower the requested output size or choose a model with a higher limit"),
    ("missing_capability", "choose a model that supports the capabilities this agent needs"),
    (
        "emergency_stop",
        "an emergency stop was active; confirm it was intended, no change is needed",
    ),
    ("tool_not_granted", "the run asked for a tool it was not granted; review the agent's grants"),
    ("gateway_unavailable", "check AI provider health under Settings > System and add a fallback"),
    ("gateway_transient", "the provider failed intermittently; check its health and capacity"),
    ("gateway_rate_limited", "the provider is rate limiting; spread runs out or add capacity"),
    ("gateway_quota", "the provider quota is exhausted; review the allowance for this provider"),
    ("gateway_auth", "the provider rejected its credentials; reconnect it under Settings > AI"),
    (
        "gateway_policy_blocked",
        "AI policy blocked the request; review the data-classification rules",
    ),
)

_QA_ADVICE = {
    "claims_evidence": "add knowledge sources so claims can cite evidence",
    "banned_patterns": "tighten the product profile and brief to avoid banned claims and patterns",
    "spam_signals": "ask for fewer hashtags, links and emphasis in the brief",
    "links": "supply approved links in the product profile or knowledge sources",
    "link_provenance": "supply approved links in the product profile or knowledge sources",
    "duplicates": "vary topics or angles; recent content already covers these",
    "length": "choose a format whose limit fits the channel (for example a thread)",
}


def _error_advice(code: str) -> str:
    for needle, advice in _ERROR_ADVICE:
        if needle in code:
            return advice
    return "review the failed runs in Settings > Activity for this error code"


def suggest(card: Mapping[str, Any]) -> list[Suggestion]:
    """Deterministic observations for one agent from its (already computed) metrics.

    ``card`` needs: agent_key, finished, failed, blocked, top_error_codes, completion_rate,
    p90_seconds, qa, human and trend (as built by :func:`build_card`).
    """
    agent = card["agent_key"]
    out: list[Suggestion] = []
    for entry in card["top_error_codes"]:
        if entry.count < REPEATED_ERROR_MIN:
            continue
        verb = "blocked" if entry.kind == "blocked" else "failed"
        out.append(
            Suggestion(
                id=f"{agent}:repeated_error:{entry.key}",
                agent_key=agent,
                rule="repeated_error",
                severity="attention",
                text=f"{agent} {verb} {entry.count} times with {entry.key}: "
                f"{_error_advice(entry.key)}.",
                evidence={"error_code": entry.key, "count": entry.count, "kind": entry.kind},
            )
        )
    completion = card["completion_rate"]
    if (
        card["finished"] >= MIN_FINISHED_FOR_RATES
        and completion is not None
        and completion < LOW_COMPLETION_RATE
    ):
        out.append(
            Suggestion(
                id=f"{agent}:low_completion",
                agent_key=agent,
                rule="low_completion",
                severity="attention",
                text=f"{agent} completed {completion:.0%} of {card['finished']} finished runs "
                f"(below {LOW_COMPLETION_RATE:.0%}): review its most common error codes.",
                evidence={"completion_rate": completion, "finished": card["finished"]},
            )
        )
    qa = card["qa"]
    if qa is not None and qa.evaluated >= QA_MIN_EVALUATED:
        fail_rate = qa.failed / qa.evaluated
        if fail_rate >= QA_FAIL_RATE and qa.top_reasons:
            top = qa.top_reasons[0]
            advice = _QA_ADVICE.get(top.key, "review the failing QA checks on its drafts")
            out.append(
                Suggestion(
                    id=f"{agent}:qa_failures:{top.key}",
                    agent_key=agent,
                    rule="qa_failures",
                    severity="attention",
                    text=f"{agent} drafts failed QA {qa.failed} of {qa.evaluated} times, mostly "
                    f"on {top.key}: {advice}.",
                    evidence={"failed": qa.failed, "evaluated": qa.evaluated, "check": top.key},
                )
            )
    human = card["human"]
    if human is not None:
        decided = human.approved + human.rejected
        if decided >= REJECTION_MIN_DECISIONS and human.rejected / decided >= REJECTION_RATE:
            out.append(
                Suggestion(
                    id=f"{agent}:frequent_rejection",
                    agent_key=agent,
                    rule="frequent_rejection",
                    severity="attention",
                    text=f"Reviewers rejected {human.rejected} of {decided} decided drafts from "
                    f"{agent}: read the rejection notes and refine the product profile or brief.",
                    evidence={"rejected": human.rejected, "decided": decided},
                )
            )
    drop = card["trend"].completion_rate.delta
    if (
        drop is not None
        and drop <= -TREND_DROP_POINTS
        and card["finished"] >= MIN_FINISHED_FOR_RATES
    ):
        out.append(
            Suggestion(
                id=f"{agent}:declining",
                agent_key=agent,
                rule="declining_completion",
                severity="info",
                text=f"{agent} completion rate fell {abs(drop) * 100:.0f} points versus the "
                "previous period: check what changed (model, provider, knowledge sources).",
                evidence={"delta": drop},
            )
        )
    p90 = card["p90_seconds"]
    if p90 is not None and p90 >= SLOW_P90_SECONDS and card["finished"] >= MIN_FINISHED_FOR_RATES:
        out.append(
            Suggestion(
                id=f"{agent}:slow_runs",
                agent_key=agent,
                rule="slow_runs",
                severity="info",
                text=f"{agent} runs take up to {p90:.0f}s (p90): consider a faster model for "
                "this task.",
                evidence={"p90_seconds": p90},
            )
        )
    return out


class _ErrorEntry(TopCount):
    kind: str  # failed | blocked


def build_card(
    agent_key: str,
    cur: Mapping[str, Any],
    previous: Mapping[str, Any] | None,
    errors: Sequence[tuple[str, str, int]],
    consumption: ConsumptionMetrics | None,
    qa: QaMetrics | None,
    human: HumanMetrics | None,
    downstream: DownstreamMetrics | None,
) -> AgentScorecard:
    finished = cur["finished"]
    entries = [
        _ErrorEntry(key=code, count=count, kind=kind)
        for code, kind, count in sorted(errors, key=lambda e: (-e[2], e[0]))[:TOP_ERRORS]
    ]
    trend = build_trend(cur, previous)
    fields: dict[str, Any] = {
        "agent_key": agent_key,
        "finished": finished,
        "failed": cur["failed"],
        "blocked": cur["blocked"],
        "top_error_codes": entries,
        "completion_rate": rate(cur["succeeded"], finished),
        "p90_seconds": cur.get("p90_seconds"),
        "qa": qa,
        "human": human,
        "trend": trend,
    }
    return AgentScorecard(
        agent_key=agent_key,
        runs=cur["runs"],
        finished=finished,
        succeeded=cur["succeeded"],
        failed=cur["failed"],
        blocked=cur["blocked"],
        cancelled=cur["cancelled"],
        in_progress=cur["in_progress"],
        completion_rate=fields["completion_rate"],
        failure_rate=rate(cur["failed"], finished),
        blocked_rate=rate(cur["blocked"], finished),
        top_error_codes=[TopCount(key=e.key, count=e.count) for e in entries],
        median_seconds=cur.get("median_seconds"),
        p90_seconds=cur.get("p90_seconds"),
        avg_steps=cur.get("avg_steps"),
        consumption=consumption,
        qa=qa,
        human=human,
        downstream=downstream,
        trend=trend,
        suggestions=suggest(fields),
    )


# ------------------------------------------------------------------------------ data access
_RUN_AGGREGATE = (
    "SELECT r.agent_key, "
    "CASE WHEN r.created_at >= :cur_start THEN 'cur' ELSE 'prev' END AS period, "
    "count(*)::int AS runs, "
    "count(*) FILTER (WHERE r.status = 'succeeded')::int AS succeeded, "
    "count(*) FILTER (WHERE r.status = 'failed')::int AS failed, "
    "count(*) FILTER (WHERE r.status = 'blocked')::int AS blocked, "
    "count(*) FILTER (WHERE r.status = 'cancelled')::int AS cancelled, "
    "count(*) FILTER (WHERE r.status IN ('queued', 'running'))::int AS in_progress, "
    "round((avg(r.step_count) FILTER (WHERE r.status IN ('succeeded', 'failed', 'blocked')))"
    "::numeric, 2) AS avg_steps, "
    "percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM r.finished_at - r.started_at))"
    " FILTER (WHERE r.started_at IS NOT NULL AND r.finished_at IS NOT NULL) AS median_seconds, "
    "percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM r.finished_at - r.started_at))"
    " FILTER (WHERE r.started_at IS NOT NULL AND r.finished_at IS NOT NULL) AS p90_seconds "
    "FROM agent_runs r WHERE r.tenant_id = :t AND r.workspace_id = :w "
    "AND r.created_at >= :prev_start AND r.created_at < :now {product} "
    "GROUP BY r.agent_key, period"
)
_RUN_TOKENS = (
    "SELECT r.agent_key, "
    "CASE WHEN r.created_at >= :cur_start THEN 'cur' ELSE 'prev' END AS period, "
    "sum(a.input_tokens + a.output_tokens)::bigint AS tokens "
    "FROM agent_runs r CROSS JOIN LATERAL "
    "jsonb_array_elements_text(r.gateway_request_ids) AS g(id) "
    "JOIN ai_requests a ON a.id::text = g.id AND a.tenant_id = r.tenant_id "
    "AND a.workspace_id = r.workspace_id "
    "WHERE r.tenant_id = :t AND r.workspace_id = :w "
    "AND r.created_at >= :prev_start AND r.created_at < :now {product} "
    "GROUP BY r.agent_key, period"
)
_ERRORS = (
    "SELECT r.agent_key, r.error_code, r.status, count(*)::int AS n FROM agent_runs r "
    "WHERE r.tenant_id = :t AND r.workspace_id = :w AND r.created_at >= :cur_start "
    "AND r.created_at < :now AND r.status IN ('failed', 'blocked') "
    "AND r.error_code IS NOT NULL {product} GROUP BY 1, 2, 3"
)
_CONSUMPTION = (
    "SELECT r.agent_key, a.connector_type, a.model, count(*)::int AS requests, "
    "COALESCE(sum(a.input_tokens), 0)::bigint AS input_tokens, "
    "COALESCE(sum(a.output_tokens), 0)::bigint AS output_tokens, "
    "sum(a.cost_estimate_usd) AS cost, "
    "count(*) FILTER (WHERE a.cost_estimate_usd IS NULL)::int AS no_cost, "
    "count(*) FILTER (WHERE a.cost_estimate_usd IS NOT NULL AND NOT a.cost_certain)::int "
    "AS uncertain "
    "FROM agent_runs r CROSS JOIN LATERAL "
    "jsonb_array_elements_text(r.gateway_request_ids) AS g(id) "
    "JOIN ai_requests a ON a.id::text = g.id AND a.tenant_id = r.tenant_id "
    "AND a.workspace_id = r.workspace_id "
    "WHERE r.tenant_id = :t AND r.workspace_id = :w AND r.created_at >= :cur_start "
    "AND r.created_at < :now {product} GROUP BY 1, 2, 3"
)
# QA of the versions an agent itself wrote (author_type = 'agent') for assets its runs created.
_QA = (
    "SELECT r.agent_key, q.status, count(*)::int AS n FROM agent_runs r "
    "JOIN content_assets ca ON ca.created_by_run = r.id AND ca.tenant_id = r.tenant_id "
    "AND ca.workspace_id = r.workspace_id "
    "JOIN content_versions v ON v.asset_id = ca.id AND v.author_type = 'agent' "
    "AND v.tenant_id = r.tenant_id AND v.workspace_id = r.workspace_id "
    "JOIN content_qa_results q ON q.version_id = v.id AND q.tenant_id = r.tenant_id "
    "AND q.workspace_id = r.workspace_id "
    "WHERE r.tenant_id = :t AND r.workspace_id = :w AND r.created_at >= :cur_start "
    "AND r.created_at < :now {product} GROUP BY 1, 2"
)
_QA_REASONS = (
    "SELECT r.agent_key, c.item ->> 'key' AS check_key, count(*)::int AS n "
    "FROM agent_runs r "
    "JOIN content_assets ca ON ca.created_by_run = r.id AND ca.tenant_id = r.tenant_id "
    "AND ca.workspace_id = r.workspace_id "
    "JOIN content_versions v ON v.asset_id = ca.id AND v.author_type = 'agent' "
    "AND v.tenant_id = r.tenant_id AND v.workspace_id = r.workspace_id "
    "JOIN content_qa_results q ON q.version_id = v.id AND q.tenant_id = r.tenant_id "
    "AND q.workspace_id = r.workspace_id "
    "CROSS JOIN LATERAL jsonb_array_elements(q.checks) AS c(item) "
    "WHERE r.tenant_id = :t AND r.workspace_id = :w AND r.created_at >= :cur_start "
    "AND r.created_at < :now AND c.item ->> 'status' IN ('warn', 'fail') {product} "
    "GROUP BY 1, 2"
)
# Latest human decision per asset created by an agent run.
_HUMAN = (
    "SELECT r.agent_key, count(DISTINCT ca.id)::int AS assets, "
    "count(DISTINCT ca.id) FILTER (WHERE d.decision = 'approved')::int AS approved, "
    "count(DISTINCT ca.id) FILTER (WHERE d.decision = 'rejected')::int AS rejected "
    "FROM agent_runs r "
    "JOIN content_assets ca ON ca.created_by_run = r.id AND ca.tenant_id = r.tenant_id "
    "AND ca.workspace_id = r.workspace_id "
    "LEFT JOIN LATERAL (SELECT ap.decision FROM approvals ap WHERE ap.asset_id = ca.id "
    "AND ap.tenant_id = ca.tenant_id AND ap.workspace_id = ca.workspace_id "
    "ORDER BY ap.created_at DESC, ap.id DESC LIMIT 1) d ON true "
    "WHERE r.tenant_id = :t AND r.workspace_id = :w AND r.created_at >= :cur_start "
    "AND r.created_at < :now {product} GROUP BY 1"
)
# Downstream: assets with a published publication, and clicks on links tracked for those.
_DOWNSTREAM = (
    "SELECT r.agent_key, "
    "count(DISTINCT ca.id) FILTER (WHERE ca.published_at IS NOT NULL "
    "OR EXISTS (SELECT 1 FROM publications pb WHERE pb.content_asset_id = ca.id "
    "AND pb.tenant_id = ca.tenant_id AND pb.workspace_id = ca.workspace_id "
    "AND pb.status = 'published'))::int AS published, "
    "count(DISTINCT l.id)::int AS tracked_links, "
    "count(k.id)::int AS clicks "
    "FROM agent_runs r "
    "JOIN content_assets ca ON ca.created_by_run = r.id AND ca.tenant_id = r.tenant_id "
    "AND ca.workspace_id = r.workspace_id "
    "LEFT JOIN publications p ON p.content_asset_id = ca.id AND p.tenant_id = ca.tenant_id "
    "AND p.workspace_id = ca.workspace_id AND p.status = 'published' "
    "LEFT JOIN tracked_links l ON l.publication_id = p.id AND l.tenant_id = p.tenant_id "
    "AND l.workspace_id = p.workspace_id "
    "LEFT JOIN tracked_link_clicks k ON k.link_id = l.id AND k.tenant_id = l.tenant_id "
    "AND k.workspace_id = l.workspace_id "
    "WHERE r.tenant_id = :t AND r.workspace_id = :w AND r.created_at >= :cur_start "
    "AND r.created_at < :now {product} GROUP BY 1"
)


def _consumption(rows: Sequence[Any]) -> ConsumptionMetrics | None:
    if not rows:
        return None
    costs = [row.cost for row in rows if row.cost is not None]
    no_cost = sum(row.no_cost for row in rows)
    uncertain = sum(row.uncertain for row in rows)
    return ConsumptionMetrics(
        requests=sum(row.requests for row in rows),
        input_tokens=sum(row.input_tokens for row in rows),
        output_tokens=sum(row.output_tokens for row in rows),
        cost_estimate_usd=sum(costs, Decimal(0)) if costs else None,
        cost_certain=(no_cost == 0 and uncertain == 0) if costs else None,
        requests_without_cost=no_cost,
        mix=[
            ModelMixEntry(connector_type=row.connector_type, model=row.model, requests=row.requests)
            for row in sorted(rows, key=lambda r: (-r.requests, str(r.model)))
        ],
    )


async def agent_performance(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    days: int,
    product_id: UUID | None = None,
) -> AgentPerformance:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    product = "AND r.product_id = :product_id" if product_id else ""

    def sql(statement: str) -> Any:
        return text(statement.format(product=product))

    async with tenant_transaction(session, tenant_id, workspace_id):
        clock = (await session.execute(text("SELECT now() AS now"))).one().now
        params: dict[str, Any] = {
            "t": tenant_id,
            "w": workspace_id,
            "now": clock,
            "cur_start": clock - timedelta(days=days),
            "prev_start": clock - timedelta(days=2 * days),
        }
        if product_id:
            params["product_id"] = product_id

        async def fetch(statement: str) -> list[Any]:
            return list((await session.execute(sql(statement), params)).all())

        run_rows = await fetch(_RUN_AGGREGATE)
        token_rows = await fetch(_RUN_TOKENS)
        error_rows = await fetch(_ERRORS)
        consumption_rows = await fetch(_CONSUMPTION)
        qa_rows = await fetch(_QA)
        reason_rows = await fetch(_QA_REASONS)
        human_rows = await fetch(_HUMAN)
        downstream_rows = await fetch(_DOWNSTREAM)

    periods: dict[str, dict[str, dict[str, Any]]] = defaultdict(dict)
    for row in run_rows:
        data = dict(row._mapping)
        data["finished"] = data["succeeded"] + data["failed"] + data["blocked"]
        data["median_seconds"] = _num(data["median_seconds"])
        data["p90_seconds"] = _num(data["p90_seconds"])
        data["avg_steps"] = _num(data["avg_steps"])
        periods[row.agent_key][row.period] = data
    for row in token_rows:
        if row.agent_key in periods and row.period in periods[row.agent_key]:
            periods[row.agent_key][row.period]["tokens"] = float(row.tokens)

    errors: dict[str, list[tuple[str, str, int]]] = defaultdict(list)
    for row in error_rows:
        errors[row.agent_key].append((row.error_code, row.status, row.n))
    consumption_by: dict[str, list[Any]] = defaultdict(list)
    for row in consumption_rows:
        consumption_by[row.agent_key].append(row)
    qa_counts: dict[str, dict[str, int]] = defaultdict(dict)
    for row in qa_rows:
        qa_counts[row.agent_key][row.status] = row.n
    reasons: dict[str, list[TopCount]] = defaultdict(list)
    for row in reason_rows:
        reasons[row.agent_key].append(TopCount(key=row.check_key, count=row.n))
    humans = {row.agent_key: row for row in human_rows}
    downstreams = {row.agent_key: row for row in downstream_rows}

    cards: list[AgentScorecard] = []
    for agent_key in sorted(periods):
        cur = periods[agent_key].get("cur")
        if cur is None:
            continue  # only agents that ran in the selected period get a scorecard
        qa: QaMetrics | None = None
        if agent_key in qa_counts:
            counts = qa_counts[agent_key]
            qa = QaMetrics(
                evaluated=sum(counts.values()),
                passed=counts.get("pass", 0),
                warned=counts.get("warn", 0),
                failed=counts.get("fail", 0),
                top_reasons=sorted(reasons[agent_key], key=lambda t: (-t.count, t.key))[:5],
            )
        human = None
        downstream = None
        if agent_key in humans:
            h = humans[agent_key]
            human = HumanMetrics(
                approved=h.approved,
                rejected=h.rejected,
                awaiting_decision=h.assets - h.approved - h.rejected,
            )
            d = downstreams.get(agent_key)
            if d is not None:
                downstream = DownstreamMetrics(
                    published_assets=d.published,
                    tracked_clicks=d.clicks if d.tracked_links > 0 else None,
                )
        cards.append(
            build_card(
                agent_key,
                cur,
                periods[agent_key].get("prev"),
                errors[agent_key],
                _consumption(consumption_by[agent_key]),
                qa,
                human,
                downstream,
            )
        )
    return AgentPerformance(
        days=days,
        product_id=product_id,
        period_start=params["cur_start"],
        period_end=clock,
        agents=cards,
    )


def _num(value: Any) -> float | None:
    return None if value is None else round(float(value), 3)
