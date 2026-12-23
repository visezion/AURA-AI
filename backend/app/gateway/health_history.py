"""AI provider health history: sanitised, truncated per-check rows pruned on insert."""

import re
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

DETAIL_MAX = 200
_CONTROL = re.compile(r"[\x00-\x1f\x7f]+")


def sanitize_detail(detail: str | None) -> str:
    return _CONTROL.sub(" ", detail or "").strip()[:DETAIL_MAX]


async def record_health_check(
    session: AsyncSession,
    tenant_id: UUID,
    provider_id: UUID,
    *,
    healthy: bool,
    latency_ms: int,
    detail: str | None,
    source: str,
    history_days: int,
) -> None:
    """Insert one history row and prune this provider's expired rows (tenant txn required)."""
    await session.execute(
        text(
            "INSERT INTO ai_provider_health_checks (id, tenant_id, provider_id, healthy, "
            "latency_ms, detail, source, checked_at) "
            "VALUES (:id, :t, :p, :h, :l, :d, :s, clock_timestamp())"
        ),
        {
            "id": uuid4(), "t": tenant_id, "p": provider_id, "h": healthy,
            "l": max(int(latency_ms), 0), "d": sanitize_detail(detail), "s": source,
        },
    )  # fmt: skip
    await session.execute(
        text(
            "DELETE FROM ai_provider_health_checks WHERE tenant_id = :t AND provider_id = :p "
            "AND checked_at < now() - make_interval(days => :days)"
        ),
        {"t": tenant_id, "p": provider_id, "days": history_days},
    )
