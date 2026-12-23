"""Pure statistics for experiments (standard library only, no I/O).

Two tests are used, both two-sided with a Bonferroni-adjusted alpha across the comparisons made
against the control:

* ``two_proportion`` - pooled two-proportion z-test (conversion, click and open rates). The
  confidence interval is for the difference in rates (unpooled standard error).
* ``count_ratio`` - conditional test for two event counts observed under equal exposure
  (z = (b - a) / sqrt(a + b), the normal approximation of Binomial(a + b, 1/2)). The confidence
  interval is for the rate ratio b / a (log scale).

The normal approximation is only trusted when each arm has at least ``MIN_EVENTS`` events and
``MIN_EVENTS`` non-events (proportions) or the pair has at least ``2 * MIN_EVENTS`` events
(counts).
"""

import math
from dataclasses import dataclass
from statistics import NormalDist

NORMAL = NormalDist()
MIN_EVENTS = 5


@dataclass(frozen=True)
class TestResult:
    __test__ = False  # not a pytest class

    estimate: float | None  # difference in rates, or rate ratio
    ci_low: float | None
    ci_high: float | None
    z: float | None
    p_value: float | None
    reliable: bool  # False when the normal approximation is not trustworthy
    reason: str | None = None


def z_critical(alpha: float) -> float:
    return NORMAL.inv_cdf(1 - alpha / 2)


def p_from_z(z: float) -> float:
    return min(1.0, math.erfc(abs(z) / math.sqrt(2)))


def bonferroni(alpha: float, comparisons: int) -> float:
    return alpha / max(comparisons, 1)


def two_proportion(
    successes_a: int, trials_a: int, successes_b: int, trials_b: int, alpha: float
) -> TestResult:
    """Variant (b) against control (a): the estimate is rate_b - rate_a."""
    if trials_a <= 0 or trials_b <= 0:
        return TestResult(None, None, None, None, None, False, "no_trials")
    if not (0 <= successes_a <= trials_a and 0 <= successes_b <= trials_b):
        return TestResult(None, None, None, None, None, False, "successes_exceed_trials")
    rate_a, rate_b = successes_a / trials_a, successes_b / trials_b
    diff = rate_b - rate_a
    pooled = (successes_a + successes_b) / (trials_a + trials_b)
    se_pooled = math.sqrt(pooled * (1 - pooled) * (1 / trials_a + 1 / trials_b))
    z = 0.0 if se_pooled == 0 else diff / se_pooled
    p_value = 1.0 if se_pooled == 0 else p_from_z(z)
    se = math.sqrt(rate_a * (1 - rate_a) / trials_a + rate_b * (1 - rate_b) / trials_b)
    crit = z_critical(alpha)
    reliable = all(
        value >= MIN_EVENTS
        for value in (successes_a, trials_a - successes_a, successes_b, trials_b - successes_b)
    )
    return TestResult(
        diff,
        diff - crit * se,
        diff + crit * se,
        z,
        p_value,
        reliable,
        None if reliable else "too_few_events",
    )


def count_ratio(count_a: int, count_b: int, alpha: float) -> TestResult:
    """Variant (b) against control (a) under equal exposure: the estimate is count_b / count_a."""
    if count_a < 0 or count_b < 0:
        return TestResult(None, None, None, None, None, False, "invalid_counts")
    total = count_a + count_b
    if total == 0:
        return TestResult(None, None, None, None, None, False, "no_events")
    z = (count_b - count_a) / math.sqrt(total)
    p_value = p_from_z(z)
    ratio = low = high = None
    if count_a > 0 and count_b > 0:
        ratio = count_b / count_a
        spread = z_critical(alpha) * math.sqrt(1 / count_a + 1 / count_b)
        low, high = ratio * math.exp(-spread), ratio * math.exp(spread)
    reliable = total >= 2 * MIN_EVENTS and count_a > 0 and count_b > 0
    return TestResult(
        ratio, low, high, z, p_value, reliable, None if reliable else "too_few_events"
    )
