"""Pure, deterministic campaign logic: slot generation, theme weighting, evaluator, autopilot.

Nothing here touches the database or the network, so it is unit-testable and replay-safe.
"""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from typing import Any

CHANNELS = ("mastodon", "bluesky", "blog", "email", "generic")
OBJECTIVES = ("awareness", "traffic", "signups", "engagement", "launch")
# Metrics the publishing module actually collects (metric_observations.metrics keys).
COLLECTED_METRICS = ("likes", "reposts", "replies")
DEFAULT_THEME = "general"
FIRST_POST_HOUR_UTC = 9
SLOT_SPACING_HOURS = 4
MAX_WEIGHT, MIN_WEIGHT = 3.0, 0.1
MIN_SAMPLES_PER_THEME = 3
POOR_RATIO, STRONG_RATIO = 0.5, 1.5
_GOLDEN = 0.6180339887498949


def default_format(channel: str) -> str:
    return {"blog": "article", "email": "newsletter"}.get(channel, "post")


@dataclass(frozen=True)
class SlotSpec:
    channel: str
    planned_at: datetime
    format: str
    theme: str


def normalize_themes(themes: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """Themes as ``[{"name", "weight"}]``; invalid entries are dropped (stored data is trusted
    only after shape checks)."""
    result: list[dict[str, Any]] = []
    for item in themes:
        name = str(item.get("name", "")).strip()[:120]
        try:
            weight = float(item.get("weight", 1.0))
        except (TypeError, ValueError):
            continue
        if name and weight == weight:  # drops NaN
            result.append({"name": name, "weight": min(MAX_WEIGHT, max(MIN_WEIGHT, weight))})
    return result


def pick_theme(themes: Sequence[Mapping[str, Any]], ordinal: int) -> str:
    """Weighted deterministic choice via a golden-ratio low-discrepancy sequence."""
    clean = normalize_themes(themes)
    if not clean:
        return DEFAULT_THEME
    total = sum(t["weight"] for t in clean)
    point = ((ordinal + 1) * _GOLDEN % 1.0) * total
    running = 0.0
    for item in clean:
        running += item["weight"]
        if point < running:
            return item["name"]
    return clean[-1]["name"]


def generate_slots(
    *,
    start_date: date,
    end_date: date | None,
    channels: Sequence[str],
    cadence: Mapping[str, int],
    themes: Sequence[Mapping[str, Any]],
    window_start: datetime,
    window_end: datetime,
) -> list[SlotSpec]:
    """Slots for every channel with a cadence (posts/week) inside ``[window_start, window_end]``.

    Slot identity is (channel, planned_at): the same inputs always give the same slots, so
    inserting them with ``ON CONFLICT DO NOTHING`` is idempotent. Cadence n spreads posts over
    the week by ``floor(i*7/n)`` day offsets relative to the campaign start date.
    """
    specs: list[SlotSpec] = []
    day = max(window_start.date(), start_date)
    last = window_end.date() if end_date is None else min(window_end.date(), end_date)
    while day <= last:
        offset = (day - start_date).days % 7
        for channel in channels:
            per_week = int(cadence.get(channel, 0))
            if per_week <= 0:
                continue
            count = [i * 7 // per_week for i in range(per_week)].count(offset)
            for position in range(count):
                planned = datetime.combine(day, time(FIRST_POST_HOUR_UTC), tzinfo=UTC) + timedelta(
                    hours=SLOT_SPACING_HOURS * position
                )
                if window_start < planned <= window_end:
                    ordinal = (day - start_date).days * 24 + position * 5 + CHANNELS.index(channel)
                    specs.append(
                        SlotSpec(
                            channel, planned, default_format(channel), pick_theme(themes, ordinal)
                        )
                    )
        day += timedelta(days=1)
    return specs


# ---------------------------------------------------------------------------- analytics step
@dataclass(frozen=True)
class Observation:
    theme: str
    channel: str
    engagement: int  # likes + reposts + replies of the latest observation


def engagement_of(metrics: Mapping[str, Any]) -> int:
    total = 0
    for key in COLLECTED_METRICS:
        value = metrics.get(key)
        if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
            total += value
    return total


def evaluate_themes(
    themes: Sequence[Mapping[str, Any]], observations: Sequence[Observation]
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Deterministically re-weight themes from collected engagement; returns (themes, reasoning).

    A theme is adjusted only with at least ``MIN_SAMPLES_PER_THEME`` observed posts: a mean
    below half the campaign mean halves its weight; above 1.5x raises it by 25%. Anything else,
    including too little data, is left unchanged and recorded as such. Never invents data.
    """
    current = normalize_themes(themes)
    reasoning: list[dict[str, Any]] = []
    if not observations:
        return current, [{"decision": "no_change", "reason": "no_metrics_collected"}]
    overall = sum(o.engagement for o in observations) / len(observations)
    by_theme: dict[str, list[int]] = {}
    for item in observations:
        by_theme.setdefault(item.theme, []).append(item.engagement)
    updated: list[dict[str, Any]] = []
    for theme in current:
        samples = by_theme.get(theme["name"], [])
        weight = theme["weight"]
        if len(samples) < MIN_SAMPLES_PER_THEME:
            reasoning.append(
                {
                    "theme": theme["name"],
                    "decision": "no_change",
                    "reason": "insufficient_samples",
                    "samples": len(samples),
                    "required": MIN_SAMPLES_PER_THEME,
                }
            )
        else:
            mean = sum(samples) / len(samples)
            if overall > 0 and mean < overall * POOR_RATIO:
                weight, decision = max(MIN_WEIGHT, weight * 0.5), "down_weight"
            elif overall > 0 and mean > overall * STRONG_RATIO:
                weight, decision = min(MAX_WEIGHT, weight * 1.25), "up_weight"
            else:
                decision = "no_change"
            reasoning.append(
                {
                    "theme": theme["name"],
                    "decision": decision,
                    "mean_engagement": round(mean, 2),
                    "campaign_mean": round(overall, 2),
                    "samples": len(samples),
                    "weight_before": theme["weight"],
                    "weight_after": round(weight, 4),
                }
            )
        updated.append({"name": theme["name"], "weight": round(weight, 4)})
    return updated, reasoning


# ---------------------------------------------------------------------------- autopilot policy
@dataclass(frozen=True)
class AutopilotInput:
    qa_status: str | None
    claim_statuses: Sequence[str]
    channel: str
    allowed_channels: Sequence[str]
    approved_today_on_channel: int
    daily_cap: int
    campaign_active: bool = True


def autopilot_reasons(item: AutopilotInput) -> list[str]:
    """Reasons the autopilot must NOT approve; an empty list means allow."""
    reasons: list[str] = []
    if not item.campaign_active:
        reasons.append("campaign_not_active")
    if item.qa_status != "pass":
        reasons.append("qa_not_pass")
    if any(status != "supported" for status in item.claim_statuses):
        reasons.append("unsupported_claims")
    if item.channel not in item.allowed_channels:
        reasons.append("channel_not_allow_listed")
    if item.approved_today_on_channel >= item.daily_cap:
        reasons.append("daily_cap_reached")
    return reasons
