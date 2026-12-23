"""Platform administration (ADR-023).

Security model, in one place:

- ``platform_admins`` and ``platform_audit_events`` have no runtime-role grants. They are reached
  only through SECURITY DEFINER functions (migration 20261226_0018) that re-verify the caller's
  platform role and write the platform audit row in the same transaction as the change.
- Those functions return operational metadata (tenant name/status/plan/counts, user counts,
  job identifiers and error codes). They never return tenant content such as products, AI
  prompts, objects or job payloads. Admins therefore do not bypass RLS for tenant content.
- Reading tenant content requires an approved, time-boxed ``support_access_grants`` row (see
  ``support_access.py``); the enforcement hook is ``has_active_support_grant``.
- Admin rights are granted only with the CLI (``python -m app.cli platform-admin``).
"""

import logging
from dataclasses import dataclass
from datetime import datetime
from typing import Any
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.authentication import IdentityPrincipal
from app.core.authorization import AuthorizationDeniedError
from app.core.cache import get_cache, platform_key
from app.core.config import Settings
from app.core.flags import FLAG_KEY
from app.core.jobs import publish_job
from app.core.lifecycle import LifecycleError, runtime_transaction
from app.models import StopCapability

logger = logging.getLogger("aura.admin")

ROLE_RANK = {"readonly": 1, "support": 2, "super_admin": 3}
WORKER_HEARTBEAT_KEY = platform_key("worker", "heartbeat")

KNOWN_ERRORS = {
    "tenant_not_found": 404,
    "plan_not_found": 404,
    "subscription_not_found": 404,
    "job_not_found": 404,
    "invalid_status": 422,
    "beta_request_not_found": 404,
    "feedback_not_found": 404,
    "invalid_transition": 409,
}


@dataclass(frozen=True)
class AdminContext:
    user_id: UUID
    role: str

    def allows(self, minimum: str) -> bool:
        return ROLE_RANK.get(self.role, 0) >= ROLE_RANK[minimum]


def like_pattern(query: str | None) -> str | None:
    cleaned = (query or "").strip()[:100]
    if not cleaned:
        return None
    escaped = cleaned.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def translate_database_error(exc: DBAPIError) -> Exception:
    message = str(getattr(exc, "orig", exc))
    if "platform_admin_required" in message:
        return AuthorizationDeniedError()
    for code, status in KNOWN_ERRORS.items():
        if code in message:
            return LifecycleError(code, status)
    return exc


async def _call(session: AsyncSession, sql: str, params: dict[str, Any]) -> list[Any]:
    try:
        async with runtime_transaction(session):
            return list((await session.execute(text(sql), params)).all())
    except DBAPIError as exc:
        raise translate_database_error(exc) from exc


async def resolve_admin(session: AsyncSession, identity: IdentityPrincipal) -> AdminContext | None:
    async with runtime_transaction(session):
        row = (
            await session.execute(
                text("SELECT user_id, role FROM platform_admin_role(:issuer, :subject)"),
                {"issuer": identity.issuer, "subject": identity.subject},
            )
        ).one_or_none()
    return AdminContext(row.user_id, row.role) if row else None


# --- tenants and users ---------------------------------------------------------------------


async def list_tenants(
    session: AsyncSession,
    admin: AdminContext,
    *,
    query: str | None,
    status: str | None,
    limit: int,
    offset: int,
    tenant_id: UUID | None = None,
) -> list[Any]:
    return await _call(
        session,
        "SELECT * FROM admin_list_tenants(:a, :t, :q, :s, :l, :o)",
        {
            "a": admin.user_id,
            "t": tenant_id,
            "q": like_pattern(query),
            "s": status,
            "l": limit,
            "o": offset,
        },
    )


async def set_tenant_status(
    session: AsyncSession, admin: AdminContext, tenant_id: UUID, status: str, reason: str, key: str
) -> bool:
    rows = await _call(
        session,
        "SELECT applied FROM admin_set_tenant_status(:a, :t, :s, :r, :k)",
        {"a": admin.user_id, "t": tenant_id, "s": status, "r": reason, "k": key},
    )
    return bool(rows[0].applied)


async def set_tenant_plan(
    session: AsyncSession,
    admin: AdminContext,
    tenant_id: UUID,
    plan_code: str,
    reason: str,
    key: str,
) -> bool:
    rows = await _call(
        session,
        "SELECT applied FROM admin_set_tenant_plan(:a, :t, :p, :r, :k)",
        {"a": admin.user_id, "t": tenant_id, "p": plan_code, "r": reason, "k": key},
    )
    return bool(rows[0].applied)


async def list_users(
    session: AsyncSession,
    admin: AdminContext,
    *,
    query: str | None,
    limit: int,
    offset: int,
    key: str,
) -> list[Any]:
    return await _call(
        session,
        "SELECT * FROM admin_list_users(:a, :q, :l, :o, :k)",
        {"a": admin.user_id, "q": like_pattern(query), "l": limit, "o": offset, "k": key},
    )


# --- feature flags and emergency stops -----------------------------------------------------


async def list_flags(session: AsyncSession, admin: AdminContext, settings: Settings) -> list[dict]:
    rows = await _call(session, "SELECT * FROM admin_list_platform_flags(:a)", {"a": admin.user_id})
    stored = {row.key: row for row in rows}
    result = [
        {"key": row.key, "enabled": row.enabled, "source": "database", "updated_at": row.updated_at}
        for row in rows
    ]
    result += [
        {"key": key, "enabled": value, "source": "default", "updated_at": None}
        for key, value in sorted(settings.feature_flag_defaults.items())
        if key not in stored
    ]
    return sorted(result, key=lambda item: item["key"])


async def set_flag(
    session: AsyncSession, admin: AdminContext, key: str, enabled: bool, reason: str, idem: str
) -> bool:
    if not FLAG_KEY.fullmatch(key):
        raise LifecycleError("invalid_flag_key", 422)
    rows = await _call(
        session,
        "SELECT admin_set_platform_flag(:a, :f, :e, :r, :k) AS applied",
        {"a": admin.user_id, "f": key, "e": enabled, "r": reason, "k": idem},
    )
    return bool(rows[0].applied)


async def list_stops(session: AsyncSession, admin: AdminContext) -> list[Any]:
    return await _call(session, "SELECT * FROM admin_list_platform_stops(:a)", {"a": admin.user_id})


async def engage_stop(
    session: AsyncSession, admin: AdminContext, capability: StopCapability, reason: str, key: str
) -> bool:
    rows = await _call(
        session,
        "SELECT admin_engage_platform_stop(:a, :c, :r, :k) AS applied",
        {"a": admin.user_id, "c": capability.value, "r": reason, "k": key},
    )
    return bool(rows[0].applied)


async def release_stop(
    session: AsyncSession, admin: AdminContext, capability: StopCapability, reason: str, key: str
) -> bool:
    rows = await _call(
        session,
        "SELECT admin_release_platform_stop(:a, :c, :r, :k) AS applied",
        {"a": admin.user_id, "c": capability.value, "r": reason, "k": key},
    )
    return bool(rows[0].applied)


# --- health, jobs, announcements, audit ----------------------------------------------------


async def system_health(session: AsyncSession, admin: AdminContext) -> dict[str, Any]:
    stats = (await _call(session, "SELECT * FROM admin_system_stats(:a)", {"a": admin.user_id}))[0]
    cache_up, heartbeat = True, None
    try:
        cache = get_cache()
        await cache.ping()
        heartbeat = await cache.get(WORKER_HEARTBEAT_KEY)
    except Exception:
        cache_up = False
    return {
        "database": "up",
        "valkey": "up" if cache_up else "down",
        "queue": {
            "queued": stats.queued,
            "running": stats.running,
            "failed": stats.failed,
            "oldest_queued_seconds": stats.oldest_queued_seconds,
        },
        "dead_letters": stats.dead_lettered,
        "worker_heartbeat_at": heartbeat,
    }


async def business_summary(
    session: AsyncSession, admin: AdminContext, since: datetime
) -> dict[str, Any]:
    """Platform-wide counts only (organizations, members, subscriptions); no tenant content."""
    rows = await _call(
        session,
        "SELECT * FROM admin_business_summary(:a, :s)",
        {"a": admin.user_id, "s": since},
    )
    return dict(rows[0]._mapping)


async def list_dead_letters(session: AsyncSession, admin: AdminContext, limit: int) -> list[Any]:
    return await _call(
        session, "SELECT * FROM admin_list_dead_letters(:a, :l)", {"a": admin.user_id, "l": limit}
    )


async def retry_job(session: AsyncSession, admin: AdminContext, job_id: UUID, key: str) -> bool:
    rows = await _call(
        session,
        "SELECT * FROM admin_retry_job(:a, :j, :k)",
        {"a": admin.user_id, "j": job_id, "k": key},
    )
    row = rows[0]
    if row.applied:
        try:
            await publish_job(job_id, row.tenant_id, row.workspace_id)
        except Exception:  # the sweeper re-publishes queued rows
            logger.warning("retry publish failed; sweeper will recover")
    return bool(row.applied)


async def list_announcements(session: AsyncSession, admin: AdminContext) -> list[Any]:
    return await _call(session, "SELECT * FROM admin_list_announcements(:a)", {"a": admin.user_id})


async def create_announcement(
    session: AsyncSession,
    admin: AdminContext,
    *,
    title: str,
    body: str,
    severity: str,
    starts_at: datetime | None,
    ends_at: datetime | None,
    key: str,
) -> tuple[UUID, bool]:
    rows = await _call(
        session,
        "SELECT id, applied FROM admin_create_announcement(:a, :t, :b, :s, :st, :e, :k)",
        {
            "a": admin.user_id,
            "t": title,
            "b": body,
            "s": severity,
            "st": starts_at,
            "e": ends_at,
            "k": key,
        },
    )
    return rows[0].id, bool(rows[0].applied)


async def active_announcements(session: AsyncSession) -> list[Any]:
    async with runtime_transaction(session):
        return list(
            (
                await session.execute(
                    text(
                        "SELECT id, title, body, severity, starts_at, ends_at FROM announcements "
                        "WHERE starts_at <= now() AND (ends_at IS NULL OR ends_at > now()) "
                        "ORDER BY starts_at DESC, id LIMIT 20"
                    )
                )
            ).all()
        )


async def list_audit(session: AsyncSession, admin: AdminContext, limit: int) -> list[Any]:
    return await _call(
        session, "SELECT * FROM admin_list_audit(:a, :l)", {"a": admin.user_id, "l": limit}
    )
