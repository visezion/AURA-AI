"""Feature flags (ADR-025): config defaults, platform DB rows, then tenant DB overrides.

Flags are server-evaluated and never control security enforcement. Resolution order, most
specific first: tenant row, platform row, ``AURA_FEATURE_FLAG_DEFAULTS``, then False.
"""

import re
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.audit import write_audit_event
from app.core.config import Settings
from app.core.tenancy import tenant_transaction

FLAG_KEY = re.compile(r"^[a-z][a-z0-9_.]{1,79}$")


async def is_enabled(session: AsyncSession, settings: Settings, tenant_id: UUID, key: str) -> bool:
    if not FLAG_KEY.fullmatch(key):
        return False
    default = settings.feature_flag_defaults.get(key, False)
    try:
        async with tenant_transaction(session, tenant_id):
            rows = (
                await session.execute(
                    text(
                        "SELECT tenant_id, enabled FROM feature_flags WHERE key = :key "
                        "AND (tenant_id IS NULL OR tenant_id = :tenant_id)"
                    ),
                    {"key": key, "tenant_id": tenant_id},
                )
            ).all()
    except Exception:
        return False  # unknown state: features stay off
    tenant_row = next((r for r in rows if r.tenant_id is not None), None)
    platform_row = next((r for r in rows if r.tenant_id is None), None)
    if tenant_row is not None:
        return bool(tenant_row.enabled)
    if platform_row is not None:
        return bool(platform_row.enabled)
    return default


async def set_tenant_flag(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    key: str,
    enabled: bool,
    *,
    actor_user_id: UUID,
    idempotency_key: str,
) -> None:
    """Upsert a tenant override and audit it. Callers authorize (owner/admin) beforehand.
    Platform-wide rows are changed only by the migration/owner role."""
    if not FLAG_KEY.fullmatch(key):
        raise ValueError("invalid feature flag key")
    flag_id = uuid4()
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = (
            await session.execute(
                text(
                    "INSERT INTO feature_flags (id, tenant_id, key, enabled, updated_by) "
                    "VALUES (:id, :tenant_id, :key, :enabled, :actor) "
                    "ON CONFLICT (coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'"
                    "::uuid), key) DO UPDATE SET enabled = EXCLUDED.enabled, "
                    "updated_by = EXCLUDED.updated_by, updated_at = now() RETURNING id"
                ),
                {
                    "id": flag_id,
                    "tenant_id": tenant_id,
                    "key": key,
                    "enabled": enabled,
                    "actor": actor_user_id,
                },
            )
        ).one()
        await write_audit_event(
            session,
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            actor_user_id=actor_user_id,
            action="feature_flag.set_enabled" if enabled else "feature_flag.set_disabled",
            resource_type="feature_flag",
            resource_id=row.id,
            idempotency_key=idempotency_key,
        )
