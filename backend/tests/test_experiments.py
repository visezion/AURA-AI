"""Unit tests: experiment statistics (known values), stopping rules, verdicts, transitions."""

from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from pydantic import ValidationError

from app.api.routes.experiments import ConcludeBody, ExperimentCreate, ExperimentUpdate
from app.experiments import rules, service, stats
from app.experiments.rules import METRICS, Arm, evaluate

NOW = datetime(2026, 12, 23, 12, 0, tzinfo=UTC)
ENDS = NOW + timedelta(days=5)


def test_two_proportion_known_values() -> None:
    result = stats.two_proportion(100, 1000, 130, 1000, 0.05)
    assert result.estimate == pytest.approx(0.03)
    assert result.z == pytest.approx(2.1027, abs=1e-3)
    assert result.p_value == pytest.approx(0.0355, abs=5e-4)
    assert result.ci_low == pytest.approx(0.03 - 1.95996 * 0.014497, abs=5e-4)
    assert result.reliable


def test_two_proportion_identical_rates_and_degenerate_inputs() -> None:
    same = stats.two_proportion(50, 500, 50, 500, 0.05)
    assert same.z == 0 and same.p_value == pytest.approx(1.0)
    zero = stats.two_proportion(0, 500, 0, 500, 0.05)
    assert zero.p_value == 1.0 and not zero.reliable and zero.reason == "too_few_events"
    assert stats.two_proportion(1, 0, 1, 10, 0.05).reason == "no_trials"
    assert stats.two_proportion(11, 10, 1, 10, 0.05).reason == "successes_exceed_trials"


def test_count_ratio_known_values() -> None:
    result = stats.count_ratio(100, 130, 0.05)
    assert result.z == pytest.approx(30 / 230**0.5)
    assert result.p_value == pytest.approx(0.0479, abs=5e-4)
    assert result.estimate == pytest.approx(1.3)
    assert result.ci_low is not None and result.ci_high is not None
    assert result.ci_low < 1.3 < result.ci_high
    assert stats.count_ratio(0, 0, 0.05).reason == "no_events"
    assert not stats.count_ratio(0, 40, 0.05).reliable


def test_bonferroni_and_critical_value() -> None:
    assert stats.bonferroni(0.05, 3) == pytest.approx(0.05 / 3)
    assert stats.bonferroni(0.05, 0) == 0.05
    assert stats.z_critical(0.05) == pytest.approx(1.95996, abs=1e-4)


def arms(control: tuple[int, int], *others: tuple[int, int]) -> list[Arm]:
    result = [Arm(uuid4(), "Control", True, control[0], control[1])]
    result += [Arm(uuid4(), f"V{i}", False, c, n) for i, (c, n) in enumerate(others, start=1)]
    return result


def run(arm_list: list[Arm], metric: str = "email_click_rate", **overrides):
    config = {
        "alpha": 0.05,
        "min_sample": 100,
        "stop_rule": "end_date",
        "ends_at": ENDS,
        "now": NOW,
    }
    config.update(overrides)
    return evaluate(METRICS[metric], arm_list, **config)


def test_no_winner_before_stopping_condition_even_if_significant() -> None:
    result = run(arms((50, 1000), (150, 1000)))
    assert result["verdict"] == "in_progress" and result["winner_variant_id"] is None
    assert result["comparisons"][0]["status"] == "significantly_better"
    assert result["stop_condition"] == {"met": False, "reason": None}
    assert "No winner" in result["summary"]


def test_winner_after_end_date_when_significant_and_sufficient() -> None:
    arm_list = arms((50, 1000), (150, 1000))
    result = run(arm_list, now=ENDS)
    assert result["verdict"] == "winner"
    assert result["winner_variant_id"] == arm_list[1].variant_id
    assert result["stop_condition"]["reason"] == "end_date_reached"


def test_insufficient_data_below_min_sample_never_declares_winner() -> None:
    result = run(arms((5, 50), (20, 50)), now=ENDS)
    assert result["verdict"] == "insufficient_data" and result["winner_variant_id"] is None
    assert result["comparisons"][0]["reason"] == "below_min_sample"
    assert all(not a["sample_ok"] for a in result["arms"])


def test_not_significant_and_control_better() -> None:
    assert run(arms((50, 1000), (55, 1000)), now=ENDS)["verdict"] == "no_significant_difference"
    assert run(arms((150, 1000), (50, 1000)), now=ENDS)["verdict"] == "control_better"


def test_min_sample_rule_stops_early_but_end_date_always_caps() -> None:
    reached = run(arms((50, 1000), (150, 1000)), stop_rule="min_sample")
    assert reached["stop_condition"] == {"met": True, "reason": "min_sample_reached"}
    assert reached["verdict"] == "winner"
    short = run(arms((5, 50), (6, 1000)), stop_rule="min_sample")
    assert short["verdict"] == "in_progress"
    assert run(arms((5, 50), (6, 1000)), stop_rule="min_sample", now=ENDS)["verdict"] == (
        "insufficient_data"
    )
    # end_date rule never stops early on sample size alone
    assert run(arms((50, 1000), (150, 1000)))["stop_condition"]["met"] is False


def test_multiple_variants_use_adjusted_alpha_and_pick_best() -> None:
    # p ~ 0.03 against control: significant at 0.05 but not at 0.05 / 3.
    borderline = run(arms((100, 1000), (130, 1000), (100, 1000), (101, 1000)), now=ENDS)
    assert borderline["adjusted_alpha"] == pytest.approx(0.05 / 3)
    assert borderline["comparisons"][0]["status"] == "not_significant"
    strong = arms((50, 1000), (150, 1000), (200, 1000), (52, 1000))
    result = run(strong, now=ENDS)
    assert result["verdict"] == "winner" and result["winner_variant_id"] == strong[2].variant_id


def test_unavailable_artifact_or_too_few_events_is_insufficient() -> None:
    arm_list = arms((50, 1000), (150, 1000))
    arm_list[1].available, arm_list[1].note = False, "artifact_missing"
    result = run(arm_list, now=ENDS)
    assert result["verdict"] == "insufficient_data"
    assert result["comparisons"][0]["reason"] == "artifact_unavailable"
    few = run(arms((0, 1000), (2, 1000)), now=ENDS)
    assert few["verdict"] == "insufficient_data"
    assert few["comparisons"][0]["reason"] == "too_few_events"


def test_manual_stop_before_condition_is_stopped_early() -> None:
    result = run(arms((50, 1000), (150, 1000)), manually_stopped=True)
    assert result["verdict"] == "stopped_early" and result["winner_variant_id"] is None


def test_click_count_metric_uses_counts_as_sample() -> None:
    result = run(arms((100, 0), (160, 0)), metric="link_clicks", now=ENDS)
    assert result["verdict"] == "winner"
    assert result["comparisons"][0]["effect_kind"] == "rate_ratio"
    assert any("same audience" in a or "audience" in a for a in result["assumptions"])
    assert run(arms((10, 0), (15, 0)), metric="link_clicks", now=ENDS)["verdict"] == (
        "insufficient_data"
    )


def test_status_transitions() -> None:
    assert rules.can_transition("draft", "running")
    assert not rules.can_transition("draft", "concluded")
    assert rules.can_transition("running", "stopped")
    assert not rules.can_transition("running", "concluded")
    assert not rules.can_transition("running", "ready_to_conclude")  # beat only
    assert rules.can_transition("ready_to_conclude", "concluded")
    assert rules.can_transition("stopped", "concluded")
    assert not rules.can_transition("concluded", "running")


def definition(**overrides):
    fields = {
        "metric": "email_click_rate",
        "goal_name": None,
        "alpha": 0.05,
        "min_sample": 100,
        "stop_rule": "end_date",
        "starts_at": NOW,
        "ends_at": ENDS,
    }
    fields.update(overrides)
    return fields


def variant_list(kind="email_campaign", control=1):
    return [
        {"name": f"V{i}", "is_control": i < control, "artifact_kind": kind, "artifact_id": uuid4()}
        for i in range(2)
    ]


def test_definition_validation() -> None:
    service.validate_definition(definition(), variant_list())
    cases = [
        (definition(metric="bogus"), variant_list(), "unsupported_metric"),
        (
            definition(metric="landing_conversion_rate"),
            variant_list("tracked_link"),
            "goal_name_required",
        ),
        (definition(min_sample=5), variant_list(), "min_sample_too_small"),
        (definition(ends_at=NOW), variant_list(), "invalid_window"),
        (definition(ends_at=NOW + timedelta(days=400)), variant_list(), "window_too_long"),
        (definition(), variant_list()[:1], "variant_count_invalid"),
        (definition(), variant_list(control=0), "exactly_one_control_required"),
        (definition(), variant_list("tracked_link"), "artifact_kind_not_supported_by_metric"),
    ]
    for fields, variants, code in cases:
        with pytest.raises(service.ExperimentError) as caught:
            service.validate_definition(fields, variants)
        assert caught.value.code == code
    duplicate = variant_list()
    duplicate[1]["name"] = duplicate[0]["name"]
    with pytest.raises(service.ExperimentError):
        service.validate_definition(definition(), duplicate)


def test_metric_catalog_only_lists_recorded_metrics() -> None:
    keys = {m["key"] for m in rules.metric_catalog()}
    assert keys == {"link_clicks", "landing_conversion_rate", "email_click_rate", "email_open_rate"}
    assert all(m["caveats"] for m in rules.metric_catalog())


def test_request_models_reject_bad_input() -> None:
    body = {
        "name": "Subject test",
        "hypothesis": "A shorter subject line lifts clicks",
        "metric": "email_click_rate",
        "min_sample": 100,
        "starts_at": NOW.isoformat(),
        "ends_at": ENDS.isoformat(),
        "variants": [
            {
                "name": "A",
                "is_control": True,
                "artifact_kind": "email_campaign",
                "artifact_id": str(uuid4()),
            },
            {"name": "B", "artifact_kind": "email_campaign", "artifact_id": str(uuid4())},
        ],
    }
    assert ExperimentCreate.model_validate(body).alpha == 0.05
    with pytest.raises(ValidationError):
        ExperimentCreate.model_validate({**body, "starts_at": "2026-12-23T12:00:00"})
    with pytest.raises(ValidationError):
        ExperimentCreate.model_validate({**body, "min_sample": 5})
    with pytest.raises(ValidationError):
        ExperimentCreate.model_validate({**body, "variants": body["variants"][:1]})
    with pytest.raises(ValidationError):
        ExperimentCreate.model_validate({**body, "metric": "revenue"})
    with pytest.raises(ValidationError):
        ExperimentUpdate.model_validate({"version": 1})
    with pytest.raises(ValidationError):
        ConcludeBody.model_validate({"decision": "adopt_winner", "note": "short"})
