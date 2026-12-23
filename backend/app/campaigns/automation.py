"""Read model for autopilot run logs (``campaign_cycles``) across or within campaigns.

Only data the autonomous cycle really records is exposed: the schedule (``cycle_interval_minutes``
and ``next_cycle_at``), the autonomy level (the approval gate), the per-channel limits and the
``campaign_cycles`` outcome/summary/reasoning rows. There is no generic trigger engine.

Tenant boundary: every statement filters ``tenant_id`` and ``workspace_id`` in addition to forced
RLS; reads need workspace read access (viewer and above).
"""

import json
from typing import Any
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.campaigns.service import CampaignError
from app.core.authentication import IdentityPrincipal
from app.core.authorization import Permission, authorize_membership
from app.core.pagination import Page, decode_time_id, make_page
from app.core.tenancy import tenant_transaction

CYCLE_OUTCOMES = frozenset({"completed", "skipped", "failed", "paused"})


def _json(value: Any) -> Any:
    return json.loads(value) if isinstance(value, str) else value


def _cycle_row(row: Any) -> dict[str, Any]:
    data = dict(row._mapping)
    data["summary"] = _json(data["summary"])
    data["reasoning"] = _json(data["reasoning"])
    return data


async def list_cycles(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    *,
    campaign_id: UUID | None,
    outcome: str | None,
    limit: int,
    cursor: str | None = None,
) -> Page:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    if outcome is not None and outcome not in CYCLE_OUTCOMES:
        raise CampaignError("invalid_outcome", 422)
    after = decode_time_id(cursor)
    async with tenant_transaction(session, tenant_id, workspace_id):
        rows = (
            await session.execute(
                text(
                    "SELECT y.id, y.campaign_id, c.name AS campaign_name, y.cycle_key, "
                    "y.outcome, y.summary, y.reasoning, y.created_at "
                    "FROM campaign_cycles y JOIN campaigns c ON c.id = y.campaign_id "
                    "AND c.tenant_id = y.tenant_id AND c.workspace_id = y.workspace_id "
                    "WHERE y.tenant_id = :t AND y.workspace_id = :w "
                    "AND (CAST(:c AS uuid) IS NULL OR y.campaign_id = CAST(:c AS uuid)) "
                    "AND (CAST(:o AS text) IS NULL OR y.outcome = CAST(:o AS text)) "
                    "AND (CAST(:ca AS timestamptz) IS NULL "
                    "OR (y.created_at, y.id) < (CAST(:ca AS timestamptz), CAST(:ci AS uuid))) "
                    "ORDER BY y.created_at DESC, y.id DESC LIMIT :n"
                ),
                {
                    "t": tenant_id,
                    "w": workspace_id,
                    "c": campaign_id,
                    "o": outcome,
                    "ca": after[0] if after else None,
                    "ci": after[1] if after else None,
                    "n": limit + 1,
                },
            )
        ).all()
    return make_page(rows, limit, [_cycle_row(r) for r in rows], lambda r: (r.created_at, r.id))
