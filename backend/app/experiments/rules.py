"""Metric catalog, status transitions, stopping rules and verdicts (pure, no I/O)."""

from dataclasses import dataclass
from datetime import datetime
from typing import Any
from uuid import UUID

from app.experiments import stats

STATUSES = ("draft", "running", "ready_to_conclude", "stopped", "concluded")
STOP_RULES = ("end_date", "min_sample")
LINK_ARTIFACTS = ("tracked_link", "publication", "content_asset")
ARTIFACT_KINDS = ("tracked_link", "publication", "content_asset", "email_campaign")
MIN_VARIANTS, MAX_VARIANTS = 2, 4
MIN_SAMPLE_FLOOR = 20
MAX_RUNNING_PER_WORKSPACE = 25
MAX_WINDOW_DAYS = 120

# status -> statuses a human action may move it to ("ready_to_conclude" is set only by the beat).
HUMAN_TRANSITIONS: dict[str, tuple[str, ...]] = {
    "draft": ("running",),
    "running": ("stopped",),
    "ready_to_conclude": ("stopped", "concluded"),
    "stopped": ("concluded",),
    "concluded": (),
}


@dataclass(frozen=True)
class MetricDef:
    key: str
    label: str
    kind: str  # "proportion" (successes / trials) or "count" (equal-exposure event counts)
    artifact_kinds: tuple[str, ...]
    requires_goal: bool
    description: str
    caveats: tuple[str, ...]


METRICS: dict[str, MetricDef] = {
    "link_clicks": MetricDef(
        "link_clicks",
        "Tracked-link clicks",
        "count",
        LINK_ARTIFACTS,
        False,
        "Clicks recorded on /l/{slug} links, compared as counts between variants.",
        (
            "Compares counts, not rates: it assumes every variant was shown to a similar audience "
            "size. If reach differs, the comparison is not valid.",
            "Raw click records are kept 90 days.",
        ),
    ),
    "landing_conversion_rate": MetricDef(
        "landing_conversion_rate",
        "Landing conversion rate",
        "proportion",
        LINK_ARTIFACTS,
        True,
        "Share of visitor-days that landed through the variant's tracked link (utm_id) and then "
        "fired the chosen analytics goal event on the same day.",
        (
            "Needs the AURA analytics script on the destination site and a goal event name.",
            "Visitors are counted per day (hashes rotate daily); a returning visitor counts again.",
            "Raw analytics events are kept for the site's retention period.",
        ),
    ),
    "email_click_rate": MetricDef(
        "email_click_rate",
        "Email click rate",
        "proportion",
        ("email_campaign",),
        False,
        "Share of sent messages with at least one recorded click.",
        ("Requires email tracking to be enabled; without it no clicks are recorded.",),
    ),
    "email_open_rate": MetricDef(
        "email_open_rate",
        "Email open rate",
        "proportion",
        ("email_campaign",),
        False,
        "Share of sent messages with at least one recorded open.",
        (
            "Opens are unreliable (image blocking, mail-privacy proxies inflate or hide them); "
            "prefer click rate.",
            "Requires email tracking to be enabled.",
        ),
    ),
}


def metric_catalog() -> list[dict[str, Any]]:
    return [
        {
            "key": m.key,
            "label": m.label,
            "kind": m.kind,
            "artifact_kinds": list(m.artifact_kinds),
            "requires_goal": m.requires_goal,
            "description": m.description,
            "caveats": list(m.caveats),
        }
        for m in METRICS.values()
    ]


@dataclass
class Arm:
    variant_id: UUID
    name: str
    is_control: bool
    count: int  # successes (proportion metrics) or events (count metrics)
    trials: int | None
    available: bool = True
    note: str | None = None

    @property
    def rate(self) -> float | None:
        if self.trials is None or self.trials <= 0:
            return None
        return self.count / self.trials

    def sample(self, metric: MetricDef) -> int:
        return self.count if metric.kind == "count" else (self.trials or 0)


def stop_condition(
    metric: MetricDef,
    arms: list[Arm],
    *,
    stop_rule: str,
    min_sample: int,
    ends_at: datetime,
    now: datetime,
) -> tuple[bool, str | None]:
    """The only conditions under which a decision may be made."""
    if now >= ends_at:
        return True, "end_date_reached"
    if (
        stop_rule == "min_sample"
        and arms
        and all(arm.available and arm.sample(metric) >= min_sample for arm in arms)
    ):
        return True, "min_sample_reached"
    return False, None


def _comparison(
    metric: MetricDef, control: Arm, arm: Arm, alpha: float, adjusted: float, min_sample: int
) -> dict[str, Any]:
    base: dict[str, Any] = {
        "variant_id": arm.variant_id,
        "effect_kind": "rate_ratio" if metric.kind == "count" else "rate_difference",
        "estimate": None,
        "ci_low": None,
        "ci_high": None,
        "z": None,
        "p_value": None,
        "status": "insufficient_data",
        "reason": None,
    }
    if not (control.available and arm.available):
        base["reason"] = "artifact_unavailable"
        return base
    if control.sample(metric) < min_sample or arm.sample(metric) < min_sample:
        base["reason"] = "below_min_sample"
        return base
    if metric.kind == "count":
        result = stats.count_ratio(control.count, arm.count, adjusted)
    else:
        result = stats.two_proportion(
            control.count, control.trials or 0, arm.count, arm.trials or 0, adjusted
        )
    base.update(
        estimate=result.estimate,
        ci_low=result.ci_low,
        ci_high=result.ci_high,
        z=result.z,
        p_value=result.p_value,
    )
    if not result.reliable or result.p_value is None or result.estimate is None:
        base["reason"] = result.reason or "too_few_events"
        return base
    if result.p_value < adjusted:
        better = result.estimate > (1.0 if metric.kind == "count" else 0.0)
        base["status"] = "significantly_better" if better else "significantly_worse"
    else:
        base["status"] = "not_significant"
    return base


def _summary(verdict: str, winner: Arm | None, stop_reason: str | None) -> str:
    if verdict == "in_progress":
        return (
            "Still collecting data. No winner can be declared until the stopping condition is met."
        )
    if verdict == "stopped_early":
        return "Stopped before its stopping condition was met. No winner can be declared."
    if verdict == "insufficient_data":
        return (
            "Insufficient data: at least one variant is below the minimum sample size or has too "
            "few events for a reliable test. No winner."
        )
    if verdict == "winner" and winner is not None:
        return (
            f"{winner.name} beat the control with statistical significance "
            f"(stopping condition: {stop_reason})."
        )
    if verdict == "control_better":
        return "The control performed significantly better than at least one variant. No winner."
    return "No statistically significant difference between the variants and the control."


def evaluate(
    metric: MetricDef,
    arms: list[Arm],
    *,
    alpha: float,
    min_sample: int,
    stop_rule: str,
    ends_at: datetime,
    now: datetime,
    manually_stopped: bool = False,
    window: tuple[datetime, datetime] | None = None,
) -> dict[str, Any]:
    """Compute per-arm figures, comparisons against the control and a verdict.

    A winner is only ever returned when the stopping condition is met and every comparison is
    reliable; otherwise the verdict is ``in_progress``, ``stopped_early`` or ``insufficient_data``.
    """
    control = next(arm for arm in arms if arm.is_control)
    others = [arm for arm in arms if not arm.is_control]
    adjusted = stats.bonferroni(alpha, len(others))
    met, reason = stop_condition(
        metric, arms, stop_rule=stop_rule, min_sample=min_sample, ends_at=ends_at, now=now
    )
    comparisons = [_comparison(metric, control, arm, alpha, adjusted, min_sample) for arm in others]
    winner: Arm | None = None
    if not met:
        verdict = "stopped_early" if manually_stopped else "in_progress"
    elif any(c["status"] == "insufficient_data" for c in comparisons):
        verdict = "insufficient_data"
    else:
        better = [c for c in comparisons if c["status"] == "significantly_better"]
        worse = [c for c in comparisons if c["status"] == "significantly_worse"]
        if better:
            best = max(better, key=lambda c: c["estimate"])
            winner = next(arm for arm in others if arm.variant_id == best["variant_id"])
            verdict = "winner"
        elif worse:
            verdict = "control_better"
        else:
            verdict = "no_significant_difference"
    method = (
        "Equal-exposure conditional z-test on event counts (rate ratio vs control)"
        if metric.kind == "count"
        else "Pooled two-proportion z-test vs control (difference in rates)"
    )
    return {
        "metric": metric.key,
        "method": f"{method}; two-sided, Bonferroni-adjusted across {len(others)} comparison(s).",
        "alpha": alpha,
        "adjusted_alpha": adjusted,
        "confidence_level": round(1 - adjusted, 6),
        "min_sample": min_sample,
        "stop_rule": stop_rule,
        "stop_condition": {"met": met, "reason": reason},
        "arms": [
            {
                "variant_id": arm.variant_id,
                "name": arm.name,
                "is_control": arm.is_control,
                "count": arm.count,
                "trials": arm.trials,
                "rate": arm.rate,
                "sample": arm.sample(metric),
                "sample_ok": arm.available and arm.sample(metric) >= min_sample,
                "available": arm.available,
                "note": arm.note,
            }
            for arm in arms
        ],
        "comparisons": comparisons,
        "verdict": verdict,
        "winner_variant_id": winner.variant_id if winner else None,
        "summary": _summary(verdict, winner, reason),
        "assumptions": list(metric.caveats),
        "window_start": window[0] if window else None,
        "window_end": window[1] if window else None,
        "computed_at": now,
    }


def can_transition(current: str, target: str) -> bool:
    return target in HUMAN_TRANSITIONS.get(current, ())
