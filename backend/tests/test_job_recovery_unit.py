"""Unit tests for the worker-loss recovery decisions (no database)."""

from pathlib import Path

import yaml

from app.core.jobs import HANDLERS
from app.research.jobs import RETRY_SUFFIX, next_retry_key


def test_retry_key_is_deterministic_and_single_use() -> None:
    first = next_retry_key("research-run:abc")
    assert first == f"research-run:abc{RETRY_SUFFIX}"
    assert next_retry_key("research-run:abc") == first  # deterministic
    assert next_retry_key(first or "") is None  # the one retry is already spent


def test_retry_key_never_exceeds_the_column_width() -> None:
    key = next_retry_key("k" * 160)
    assert key is not None and len(key) == 160 and key.endswith(RETRY_SUFFIX)
    assert next_retry_key(key) is None


def test_agent_driving_handlers_settle_on_dead_letter_with_bounded_attempts() -> None:
    import app.agents.jobs  # noqa: F401
    import app.research.jobs  # noqa: F401

    assert HANDLERS["research.run"].max_attempts == 2  # original + exactly one retry
    assert HANDLERS["agent.run"].max_attempts == 1  # never auto re-executed
    assert HANDLERS["research.run"].on_dead_letter is not None
    assert HANDLERS["agent.run"].on_dead_letter is not None


def test_compose_gives_workers_a_grace_period_for_warm_shutdown() -> None:
    root = Path(__file__).resolve().parents[2]
    for name in ("docker-compose.yml", "docker-compose.prod.yml"):
        services = yaml.safe_load((root / name).read_text(encoding="utf-8"))["services"]
        assert services["worker"]["stop_grace_period"] == "300s", name
        assert "stop_grace_period" in services["beat"], name
