from app.analytics.growth import _metric, _rate


def make(key, value, status="ok"):
    return _metric(key, key, "funnel", value=value, source="t", status=status)


def test_untracked_metric_never_carries_a_value() -> None:
    metric = make("x", 5, "not_tracked")
    assert metric["value"] is None and metric["status"] == "not_tracked"


def test_rate_requires_real_numerator_and_positive_denominator() -> None:
    assert _rate("r", "r", make("n", 1), make("d", 4), "")["value"] == 0.25
    zero = _rate("r", "r", make("n", 0), make("d", 0), "")
    assert zero["status"] == "unavailable" and zero["value"] is None
    assert zero["reason"] == "denominator_zero"
    untracked = _rate("r", "r", make("n", 1), make("d", None, "not_tracked"), "")
    assert untracked["reason"] == "source_not_tracked" and untracked["value"] is None
    numerator_missing = _rate("r", "r", make("n", None, "not_tracked"), make("d", 5), "")
    assert numerator_missing["status"] == "unavailable"
