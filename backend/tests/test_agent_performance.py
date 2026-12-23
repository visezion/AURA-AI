"""Unit tests for agent performance metric math, suggestion rules and the HTTP contract."""

from collections.abc import Iterator
from decimal import Decimal
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from app.api.deps import request_identity
from app.core.authentication import IdentityPrincipal
from app.core.authorization import AuthorizationDeniedError
from app.core.database import get_database_session
from app.main import app
from app.ops import performance as perf

T, W = uuid4(), uuid4()
BASE = f"/api/v1/tenants/{T}/workspaces/{W}/agent-performance"


def cur(**overrides):
    base = {
        "runs": 10, "succeeded": 8, "failed": 1, "blocked": 1, "cancelled": 0, "in_progress": 0,
        "finished": 10, "median_seconds": 20.0, "p90_seconds": 40.0, "avg_steps": 4.0,
        "tokens": 1000.0,
    }  # fmt: skip
    return {**base, **overrides}


def card(**kw):
    errors = kw.pop("errors", [])
    qa = kw.pop("qa", None)
    human = kw.pop("human", None)
    previous = kw.pop("previous", None)
    return perf.build_card("content.writer", cur(**kw), previous, errors, None, qa, human, None)


def rules(c) -> dict[str, perf.Suggestion]:
    return {s.rule: s for s in c.suggestions}


def test_rate_and_delta_handle_empty_denominators() -> None:
    assert perf.rate(1, 0) is None
    assert perf.rate(1, 4) == 0.25
    assert perf.delta(None, 0.5) is None and perf.delta(0.5, None) is None
    assert perf.delta(0.5, 0.75) == -0.25


def test_percentile_matches_linear_interpolation() -> None:
    assert perf.percentile([], 0.5) is None
    assert perf.percentile([5.0], 0.9) == 5.0
    assert perf.percentile([1, 2, 3, 4], 0.5) == 2.5
    assert perf.percentile([10, 20, 30, 40, 50], 0.9) == 46.0


def test_scorecard_rates_use_finished_runs_only() -> None:
    c = card(runs=12, in_progress=2, finished=10)
    assert c.completion_rate == 0.8 and c.failure_rate == 0.1 and c.blocked_rate == 0.1
    empty = card(
        runs=2, in_progress=2, succeeded=0, failed=0, blocked=0, finished=0,
        median_seconds=None, p90_seconds=None,
    )  # fmt: skip
    assert empty.completion_rate is None and empty.failure_rate is None
    assert empty.median_seconds is None and empty.consumption is None
    assert empty.qa is None and empty.human is None and empty.downstream is None


def test_trend_against_previous_period() -> None:
    previous = cur(
        runs=8, succeeded=4, failed=4, blocked=0, finished=8, median_seconds=40.0, tokens=500.0
    )  # fmt: skip
    c = card(previous=previous)
    assert c.trend.previous_runs == 8 and c.trend.runs_delta == 2
    assert c.trend.completion_rate.previous == 0.5 and c.trend.completion_rate.delta == 0.3
    assert c.trend.median_seconds.delta == -20.0 and c.trend.tokens.delta == 500.0
    none = card(previous=None)
    assert none.trend.completion_rate.previous is None and none.trend.completion_rate.delta is None


def test_healthy_agent_has_no_suggestions() -> None:
    assert card().suggestions == []


def test_repeated_error_suggestion_names_code_and_advice() -> None:
    c = card(errors=[("context_window_exceeded", "blocked", 5), ("odd_code", "failed", 2)])
    found = [s for s in c.suggestions if s.rule == "repeated_error"]
    assert len(found) == 1  # two failures are below the threshold of three
    text = found[0].text
    assert "blocked 5 times with context_window_exceeded" in text
    assert "raise the model context" in text
    assert c.top_error_codes[0].key == "context_window_exceeded"


def test_low_completion_needs_enough_finished_runs() -> None:
    assert "low_completion" not in rules(card(succeeded=1, failed=2, blocked=0, finished=3))
    assert "low_completion" in rules(card(succeeded=5, failed=5, blocked=0, finished=10))


def test_qa_failure_rule_points_at_top_check() -> None:
    qa = perf.QaMetrics(
        evaluated=10, passed=4, warned=2, failed=4,
        top_reasons=[perf.TopCount(key="claims_evidence", count=6)],
    )  # fmt: skip
    s = rules(card(qa=qa))["qa_failures"]
    assert "add knowledge sources" in s.text and s.agent_key == "content.writer"
    few = perf.QaMetrics(evaluated=3, passed=0, warned=0, failed=3, top_reasons=qa.top_reasons)
    assert "qa_failures" not in rules(card(qa=few))


def test_rejection_decline_and_slow_rules() -> None:
    human = perf.HumanMetrics(approved=1, rejected=4, awaiting_decision=0)
    previous = cur(succeeded=10, failed=0, blocked=0, finished=10)
    c = card(human=human, previous=previous, succeeded=7, failed=3, blocked=0, p90_seconds=150.0)
    found = rules(c)
    assert {"frequent_rejection", "declining_completion", "slow_runs"} <= set(found)
    assert "fell 30 points" in found["declining_completion"].text
    assert all(s.severity in {"attention", "info"} for s in c.suggestions)


def test_suggestions_are_text_only() -> None:
    assert set(perf.Suggestion.model_fields) == {
        "id", "agent_key", "rule", "severity", "text", "evidence",
    }  # fmt: skip


def test_consumption_cost_flags() -> None:
    def row(cost, no_cost=0, uncertain=0, model="m"):
        return SimpleNamespace(
            connector_type="ollama", model=model, requests=2, input_tokens=10, output_tokens=5,
            cost=cost, no_cost=no_cost, uncertain=uncertain,
        )  # fmt: skip

    assert perf._consumption([]) is None
    none = perf._consumption([row(None, no_cost=2)])
    assert none.cost_estimate_usd is None and none.cost_certain is None
    certain = perf._consumption([row(Decimal("0.5")), row(Decimal("0.25"), model="n")])
    assert certain.cost_estimate_usd == Decimal("0.75") and certain.cost_certain is True
    assert certain.input_tokens == 20 and len(certain.mix) == 2
    mixed = perf._consumption([row(Decimal("0.5"), no_cost=1)])
    assert mixed.cost_certain is False and mixed.requests_without_cost == 1


@pytest.fixture
def client() -> Iterator[TestClient]:
    async def no_session():
        yield None

    app.dependency_overrides[request_identity] = lambda: IdentityPrincipal(
        subject="s", issuer="i", audience="a"
    )
    app.dependency_overrides[get_database_session] = no_session
    with TestClient(app) as test_client:
        yield test_client
    app.dependency_overrides.pop(request_identity, None)
    app.dependency_overrides.pop(get_database_session, None)


def test_requires_authentication() -> None:
    with TestClient(app) as anonymous:
        assert anonymous.get(BASE).status_code == 401


def test_denied_role_and_validation(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    async def denied(*args, **kwargs):
        raise AuthorizationDeniedError

    monkeypatch.setattr(perf, "authorize_membership", denied)
    assert client.get(BASE).status_code == 403
    assert client.get(BASE + "?days=91").status_code == 422
    assert client.get(BASE + "?product_id=not-a-uuid").status_code == 422
