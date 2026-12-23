"""Campaign CRUD, plan slots, automation policy, strategy requests and performance aggregates.

Tenant boundary: every statement filters ``tenant_id`` and ``workspace_id`` in addition to
forced RLS. Mutations are authorized default-deny, optimistic (``version``), idempotent (replay
is detected through the audit event for the same action and key) and audited in the same
transaction. Performance figures come from ``metric_observations`` only.
"""

import json
from collections import defaultdict
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.agents.profiles import PROFILES
from app.agents.runtime import RunContext, ToolResult
from app.campaigns.planning import (
    CHANNELS,
    COLLECTED_METRICS,
    OBJECTIVES,
    generate_slots,
)
from app.core.audit import write_audit_event
from app.core.authentication import IdentityPrincipal
from app.core.authorization import AuthorizationDeniedError, Permission, authorize_membership
from app.core.entitlements import EntitlementDeniedError
from app.core.jobs import InvalidJobError, enqueue_job
from app.core.lifecycle import ensure_stock_capacity
from app.core.pagination import (
    Page,
    cursor_datetime,
    cursor_uuid,
    decode_cursor,
    decode_time_id,
    make_page,
)
from app.core.tenancy import tenant_transaction

CAMPAIGN_ENTITLEMENT = "campaigns.active"
MAX_STRATEGY_HORIZON_DAYS = 30
EDITABLE_STATUSES = frozenset({"draft", "active", "paused"})
CLEARABLE_FIELDS = frozenset({"end_date", "audience_notes"})
SLOT_EDITABLE = frozenset({"planned", "drafted", "approved"})
AUTONOMY_LEVELS = ("manual", "assisted", "autopilot")

_CAMPAIGN_COLUMNS = (
    "id, product_id, name, objective, status, start_date, end_date, channels, cadence, "
    "audience_notes, key_messages, themes, success_metrics, budget_cents, strategy, "
    "strategy_run_id, version, paused_reason, consecutive_failures, qa_fail_count, "
    "cycle_interval_minutes, next_cycle_at, last_cycle_at, created_at, updated_at"
)
_POLICY_COLUMNS = (
    "autonomy_level, daily_cap_per_channel, allowed_channels, qa_fail_threshold, "
    "max_consecutive_failures, lookahead_days, version"
)
_SLOT_COLUMNS = (
    "id, campaign_id, channel, planned_at, format, theme, status, content_asset_id, "
    "publication_id, error_code, version"
)


class CampaignError(Exception):
    def __init__(self, code: str, status: int = 409) -> None:
        self.code = code
        self.status = status
        super().__init__(code)


def _json(value: Any) -> Any:
    return json.loads(value) if isinstance(value, str) else value


def _campaign_view(row: Any) -> dict[str, Any]:
    data = dict(row._mapping)
    for key in ("channels", "cadence", "key_messages", "themes", "success_metrics", "strategy"):
        data[key] = _json(data[key])
    data["budget_cents"] = 0
    return data


def _policy_view(row: Any) -> dict[str, Any]:
    data = dict(row._mapping)
    data["allowed_channels"] = _json(data["allowed_channels"])
    return data


def _slot_view(row: Any) -> dict[str, Any]:
    return dict(row._mapping)


# ---------------------------------------------------------------------------- shared helpers
async def _audit(
    session: AsyncSession,
    t: UUID,
    w: UUID,
    actor: UUID,
    action: str,
    campaign_id: UUID,
    key: str,
) -> None:
    await write_audit_event(
        session,
        tenant_id=t,
        workspace_id=w,
        actor_user_id=actor,
        action=action,
        resource_type="campaign",
        resource_id=campaign_id,
        idempotency_key=key,
    )


async def _replayed(
    session: AsyncSession, t: UUID, action: str, key: str, campaign_id: UUID
) -> bool:
    row = (
        await session.execute(
            text(
                "SELECT resource_id FROM audit_events WHERE tenant_id = :t AND action = :a "
                "AND idempotency_key = :k"
            ),
            {"t": t, "a": action, "k": key},
        )
    ).one_or_none()
    if row is None:
        return False
    if row.resource_id != campaign_id:
        raise CampaignError("idempotency_conflict")
    return True


async def load_campaign(
    session: AsyncSession, t: UUID, w: UUID, campaign_id: UUID, *, lock: bool = False
) -> Any:
    row = (
        await session.execute(
            text(
                f"SELECT {_CAMPAIGN_COLUMNS} FROM campaigns "  # noqa: S608
                f"WHERE id = :id AND tenant_id = :t AND workspace_id = :w"
                f"{' FOR UPDATE' if lock else ''}"
            ),
            {"id": campaign_id, "t": t, "w": w},
        )
    ).one_or_none()
    if row is None:
        raise CampaignError("campaign_not_found", 404)
    return row


async def load_policy(session: AsyncSession, t: UUID, w: UUID, campaign_id: UUID) -> Any:
    row = (
        await session.execute(
            text(
                f"SELECT {_POLICY_COLUMNS} FROM automation_policies "  # noqa: S608
                "WHERE campaign_id = :c AND tenant_id = :t AND workspace_id = :w"
            ),
            {"c": campaign_id, "t": t, "w": w},
        )
    ).one_or_none()
    if row is None:
        raise CampaignError("policy_not_found", 404)
    return row


def validate_channel_plan(
    channels: list[str], cadence: dict[str, int], success_metrics: dict[str, int]
) -> None:
    if len(set(channels)) != len(channels) or any(c not in CHANNELS for c in channels):
        raise CampaignError("invalid_channels", 422)
    if any(c not in channels for c in cadence) or any(
        not 1 <= int(v) <= 21 for v in cadence.values()
    ):
        raise CampaignError("invalid_cadence", 422)
    if any(k not in COLLECTED_METRICS for k in success_metrics) or any(
        int(v) < 1 for v in success_metrics.values()
    ):
        raise CampaignError("invalid_success_metrics", 422)


# ---------------------------------------------------------------------------- CRUD
async def create_campaign(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    data: dict[str, Any],
    key: str,
) -> dict[str, Any]:
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    t, w = tenant_id, workspace_id
    if data["objective"] not in OBJECTIVES:
        raise CampaignError("invalid_objective", 422)
    validate_channel_plan(data["channels"], data["cadence"], data["success_metrics"])
    if data.get("end_date") and data["end_date"] < data["start_date"]:
        raise CampaignError("invalid_dates", 422)
    campaign_id = uuid4()
    async with tenant_transaction(session, t, w):
        product = (
            await session.execute(
                text(
                    "SELECT 1 FROM products WHERE id = :p AND tenant_id = :t "
                    "AND workspace_id = :w AND status = 'active'"
                ),
                {"p": data["product_id"], "t": t, "w": w},
            )
        ).one_or_none()
        if product is None:
            raise CampaignError("product_not_found", 404)
        created = (
            await session.execute(
                text(
                    "INSERT INTO campaigns (id, tenant_id, workspace_id, product_id, name, "
                    "objective, start_date, end_date, channels, cadence, audience_notes, "
                    "key_messages, success_metrics, owner_user_id, owner_issuer, owner_subject, "
                    "cycle_interval_minutes, idempotency_key) VALUES (:id, :t, :w, :p, :name, "
                    ":obj, :start, :end, CAST(:channels AS jsonb), CAST(:cadence AS jsonb), "
                    ":notes, CAST(:messages AS jsonb), CAST(:metrics AS jsonb), :u, :iss, :sub, "
                    ":interval, :k) ON CONFLICT (tenant_id, idempotency_key) DO NOTHING "
                    "RETURNING id"
                ),
                {
                    "id": campaign_id,
                    "t": t,
                    "w": w,
                    "p": data["product_id"],
                    "name": data["name"],
                    "obj": data["objective"],
                    "start": data["start_date"],
                    "end": data.get("end_date"),
                    "channels": json.dumps(data["channels"]),
                    "cadence": json.dumps(data["cadence"]),
                    "notes": data.get("audience_notes"),
                    "messages": json.dumps(data["key_messages"]),
                    "metrics": json.dumps(data["success_metrics"]),
                    "u": auth.user_id,
                    "iss": identity.issuer,
                    "sub": identity.subject,
                    "interval": data["cycle_interval_minutes"],
                    "k": f"campaign:{key}",
                },
            )  # fmt: skip
        ).one_or_none()
        if created is None:
            existing = (
                await session.execute(
                    text(
                        "SELECT id, workspace_id, product_id, name FROM campaigns "
                        "WHERE tenant_id = :t AND idempotency_key = :k"
                    ),
                    {"t": t, "k": f"campaign:{key}"},
                )
            ).one()
            if (
                existing.workspace_id != w
                or existing.product_id != data["product_id"]
                or existing.name != data["name"]
            ):
                raise CampaignError("idempotency_conflict")
            campaign_id = existing.id
        else:
            await session.execute(
                text(
                    "INSERT INTO automation_policies (id, tenant_id, workspace_id, campaign_id) "
                    "VALUES (:id, :t, :w, :c)"
                ),
                {"id": uuid4(), "t": t, "w": w, "c": campaign_id},
            )
            await _audit(session, t, w, auth.user_id, "campaign.created", campaign_id, key)
    return await get_campaign(session, identity, t, w, campaign_id)


async def list_campaigns(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    *,
    status: str | None,
    limit: int,
    cursor: str | None = None,
) -> Page:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    after = decode_time_id(cursor)
    async with tenant_transaction(session, tenant_id, workspace_id):
        rows = (
            await session.execute(
                text(
                    f"SELECT {_CAMPAIGN_COLUMNS} FROM campaigns "  # noqa: S608
                    "WHERE tenant_id = :t AND workspace_id = :w "
                    "AND (CAST(:s AS text) IS NULL OR status = CAST(:s AS text)) "
                    "AND (CAST(:ca AS timestamptz) IS NULL "
                    "OR (created_at, id) < (CAST(:ca AS timestamptz), CAST(:ci AS uuid))) "
                    "ORDER BY created_at DESC, id DESC LIMIT :n"
                ),
                {
                    "t": tenant_id,
                    "w": workspace_id,
                    "s": status,
                    "ca": after[0] if after else None,
                    "ci": after[1] if after else None,
                    "n": limit + 1,
                },
            )
        ).all()
    return make_page(
        rows, limit, [_campaign_view(row) for row in rows], lambda r: (r.created_at, r.id)
    )


async def get_campaign(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    campaign_id: UUID,
) -> dict[str, Any]:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    t, w = tenant_id, workspace_id
    async with tenant_transaction(session, t, w):
        campaign = _campaign_view(await load_campaign(session, t, w, campaign_id))
        policy = _policy_view(await load_policy(session, t, w, campaign_id))
        slots = (
            await session.execute(
                text(
                    f"SELECT {_SLOT_COLUMNS} FROM campaign_plans "  # noqa: S608
                    "WHERE tenant_id = :t AND workspace_id = :w AND campaign_id = :c "
                    "ORDER BY planned_at, channel LIMIT 200"
                ),
                {"t": t, "w": w, "c": campaign_id},
            )
        ).all()
    return {**campaign, "automation": policy, "plan": [_slot_view(s) for s in slots]}


async def update_campaign(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    campaign_id: UUID,
    changes: dict[str, Any],
    version: int,
    key: str,
) -> dict[str, Any]:
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    t, w = tenant_id, workspace_id
    async with tenant_transaction(session, t, w):
        if not await _replayed(session, t, "campaign.updated", key, campaign_id):
            row = await load_campaign(session, t, w, campaign_id, lock=True)
            if row.status not in EDITABLE_STATUSES:
                raise CampaignError("invalid_state")
            if row.version != version:
                raise CampaignError("version_conflict")
            current = _campaign_view(row)
            # Explicit null clears optional fields; it is ignored for required ones.
            merged = {
                **current,
                **{k: v for k, v in changes.items() if v is not None or k in CLEARABLE_FIELDS},
            }
            if "objective" in changes and merged["objective"] not in OBJECTIVES:
                raise CampaignError("invalid_objective", 422)
            validate_channel_plan(merged["channels"], merged["cadence"], merged["success_metrics"])
            if merged["end_date"] and merged["end_date"] < merged["start_date"]:
                raise CampaignError("invalid_dates", 422)
            policy = _policy_view(await load_policy(session, t, w, campaign_id))
            if any(c not in merged["channels"] for c in policy["allowed_channels"]):
                await session.execute(
                    text(
                        "UPDATE automation_policies SET allowed_channels = CAST(:a AS jsonb), "
                        "version = version + 1, updated_at = now() WHERE campaign_id = :c "
                        "AND tenant_id = :t AND workspace_id = :w"
                    ),
                    {
                        "a": json.dumps(
                            [c for c in policy["allowed_channels"] if c in merged["channels"]]
                        ),
                        "c": campaign_id, "t": t, "w": w,
                    },
                )  # fmt: skip
            await session.execute(
                text(
                    "UPDATE campaigns SET name = :name, objective = :obj, start_date = :start, "
                    "end_date = :end, channels = CAST(:channels AS jsonb), "
                    "cadence = CAST(:cadence AS jsonb), audience_notes = :notes, "
                    "key_messages = CAST(:messages AS jsonb), "
                    "success_metrics = CAST(:metrics AS jsonb), version = version + 1, "
                    "updated_at = now() WHERE id = :id AND tenant_id = :t AND workspace_id = :w "
                    "AND version = :v"
                ),
                {
                    "name": merged["name"], "obj": merged["objective"],
                    "start": merged["start_date"], "end": merged["end_date"],
                    "channels": json.dumps(merged["channels"]),
                    "cadence": json.dumps(merged["cadence"]), "notes": merged["audience_notes"],
                    "messages": json.dumps(merged["key_messages"]),
                    "metrics": json.dumps(merged["success_metrics"]),
                    "id": campaign_id, "t": t, "w": w, "v": version,
                },
            )  # fmt: skip
            await _audit(session, t, w, auth.user_id, "campaign.updated", campaign_id, key)
    return await get_campaign(session, identity, t, w, campaign_id)


async def _transition(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    campaign_id: UUID,
    *,
    action: str,
    allowed_from: frozenset[str],
    to_status: str,
    version: int | None,
    key: str,
    reason: str | None = None,
) -> dict[str, Any]:
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    t, w = tenant_id, workspace_id
    async with tenant_transaction(session, t, w):
        if not await _replayed(session, t, action, key, campaign_id):
            row = await load_campaign(session, t, w, campaign_id, lock=True)
            if row.status not in allowed_from:
                raise CampaignError("invalid_state")
            if version is not None and row.version != version:
                raise CampaignError("version_conflict")
            extra = ""
            params: dict[str, Any] = {}
            if to_status == "active":
                policy = _policy_view(await load_policy(session, t, w, campaign_id))
                if policy["autonomy_level"] == "autopilot":
                    # An autopilot campaign runs under the activator's accountability.
                    if Permission.AUTOMATION_MANAGE not in auth.permissions:
                        raise AuthorizationDeniedError
                _ensure_activatable(_campaign_view(row))
                active = (
                    await session.execute(
                        text(
                            "SELECT count(*) FROM campaigns WHERE tenant_id = :t "
                            "AND status = 'active' AND id <> :id"
                        ),
                        {"t": t, "id": campaign_id},
                    )
                ).scalar_one()
                try:
                    await ensure_stock_capacity(session, t, CAMPAIGN_ENTITLEMENT, int(active))
                except EntitlementDeniedError as exc:
                    raise CampaignError(exc.code, 403) from exc
                extra = (
                    ", owner_user_id = :u, owner_issuer = :iss, owner_subject = :sub, "
                    "next_cycle_at = now(), consecutive_failures = 0, qa_fail_count = 0, "
                    "paused_reason = NULL"
                )
                params = {"u": auth.user_id, "iss": identity.issuer, "sub": identity.subject}
            elif to_status == "paused":
                extra = ", paused_reason = :reason"
                params = {"reason": reason or "manual"}
            await session.execute(
                text(
                    f"UPDATE campaigns SET status = :s, version = version + 1, "  # noqa: S608
                    f"updated_at = now(){extra} WHERE id = :id AND tenant_id = :t "
                    f"AND workspace_id = :w"
                ),
                {"s": to_status, "id": campaign_id, "t": t, "w": w, **params},
            )
            await _audit(session, t, w, auth.user_id, action, campaign_id, key)
    return await get_campaign(session, identity, t, w, campaign_id)


def _ensure_activatable(campaign: dict[str, Any]) -> None:
    if not any(int(campaign["cadence"].get(c, 0)) > 0 for c in campaign["channels"]):
        raise CampaignError("no_cadence", 422)
    end = campaign["end_date"]
    if end is not None and end < datetime.now(UTC).date():
        raise CampaignError("campaign_ended", 422)


async def activate_campaign(session, identity, tenant_id, workspace_id, campaign_id, version, key):
    return await _transition(
        session, identity, tenant_id, workspace_id, campaign_id, action="campaign.activated",
        allowed_from=frozenset({"draft", "paused"}), to_status="active", version=version, key=key,
    )  # fmt: skip


async def pause_campaign(session, identity, tenant_id, workspace_id, campaign_id, version, key):
    return await _transition(
        session, identity, tenant_id, workspace_id, campaign_id, action="campaign.paused",
        allowed_from=frozenset({"active"}), to_status="paused", version=version, key=key,
    )  # fmt: skip


async def archive_campaign(session, identity, tenant_id, workspace_id, campaign_id, version, key):
    return await _transition(
        session, identity, tenant_id, workspace_id, campaign_id, action="campaign.archived",
        allowed_from=frozenset({"draft", "active", "paused", "completed"}),
        to_status="archived", version=version, key=key,
    )  # fmt: skip


# ---------------------------------------------------------------------------- automation
async def set_automation(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    campaign_id: UUID,
    data: dict[str, Any],
    key: str,
) -> dict[str, Any]:
    t, w = tenant_id, workspace_id
    if data["autonomy_level"] not in AUTONOMY_LEVELS:
        raise CampaignError("invalid_autonomy_level", 422)
    permission = (
        Permission.AUTOMATION_MANAGE
        if data["autonomy_level"] == "autopilot"
        else Permission.WORKSPACE_WRITE
    )
    auth = await authorize_membership(session, identity, t, w, permission)
    async with tenant_transaction(session, t, w):
        if not await _replayed(session, t, "campaign.automation.updated", key, campaign_id):
            campaign = _campaign_view(await load_campaign(session, t, w, campaign_id, lock=True))
            if campaign["status"] == "archived":
                raise CampaignError("invalid_state")
            policy = _policy_view(await load_policy(session, t, w, campaign_id))
            if policy["version"] != data["version"]:
                raise CampaignError("version_conflict")
            allowed = list(dict.fromkeys(data["allowed_channels"]))
            if any(c not in campaign["channels"] for c in allowed):
                raise CampaignError("invalid_allowed_channels", 422)
            await session.execute(
                text(
                    "UPDATE automation_policies SET autonomy_level = :lvl, "
                    "daily_cap_per_channel = :cap, allowed_channels = CAST(:chan AS jsonb), "
                    "version = version + 1, updated_at = now() WHERE campaign_id = :c "
                    "AND tenant_id = :t AND workspace_id = :w AND version = :v"
                ),
                {
                    "lvl": data["autonomy_level"], "cap": data["daily_cap_per_channel"],
                    "chan": json.dumps(allowed), "c": campaign_id, "t": t, "w": w,
                    "v": data["version"],
                },
            )  # fmt: skip
            if data["autonomy_level"] == "autopilot":
                # The person enabling autopilot becomes the accountable actor of its approvals.
                await session.execute(
                    text(
                        "UPDATE campaigns SET owner_user_id = :u, owner_issuer = :iss, "
                        "owner_subject = :sub, updated_at = now() WHERE id = :id "
                        "AND tenant_id = :t AND workspace_id = :w"
                    ),
                    {
                        "u": auth.user_id, "iss": identity.issuer, "sub": identity.subject,
                        "id": campaign_id, "t": t, "w": w,
                    },
                )  # fmt: skip
            await _audit(
                session, t, w, auth.user_id, "campaign.automation.updated", campaign_id, key
            )
        policy = _policy_view(await load_policy(session, t, w, campaign_id))
    return policy


# ---------------------------------------------------------------------------- plan
async def list_plan(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    campaign_id: UUID,
    start: datetime | None,
    end: datetime | None,
    *,
    limit: int = 500,
    cursor: str | None = None,
) -> Page:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    after: tuple[datetime, str, UUID] | None = None
    if cursor:
        planned, channel, slot = decode_cursor(cursor, 3)
        after = (cursor_datetime(planned), channel, cursor_uuid(slot))
    async with tenant_transaction(session, tenant_id, workspace_id):
        await load_campaign(session, tenant_id, workspace_id, campaign_id)
        rows = (
            await session.execute(
                text(
                    f"SELECT {_SLOT_COLUMNS} FROM campaign_plans "  # noqa: S608
                    "WHERE tenant_id = :t AND workspace_id = :w AND campaign_id = :c "
                    "AND (CAST(:a AS timestamptz) IS NULL "
                    "OR planned_at >= CAST(:a AS timestamptz)) "
                    "AND (CAST(:b AS timestamptz) IS NULL "
                    "OR planned_at < CAST(:b AS timestamptz)) "
                    "AND (CAST(:pa AS timestamptz) IS NULL OR (planned_at, channel, id) > "
                    "(CAST(:pa AS timestamptz), CAST(:pc AS text), CAST(:pi AS uuid))) "
                    "ORDER BY planned_at, channel, id LIMIT :n"
                ),
                {
                    "t": tenant_id,
                    "w": workspace_id,
                    "c": campaign_id,
                    "a": start,
                    "b": end,
                    "pa": after[0] if after else None,
                    "pc": after[1] if after else None,
                    "pi": after[2] if after else None,
                    "n": limit + 1,
                },
            )
        ).all()
    return make_page(
        rows, limit, [_slot_view(row) for row in rows], lambda r: (r.planned_at, r.channel, r.id)
    )


async def update_slot(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    campaign_id: UUID,
    slot_id: UUID,
    *,
    action: str,
    planned_at: datetime | None,
    version: int,
    key: str,
) -> dict[str, Any]:
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    t, w = tenant_id, workspace_id
    audit_action = f"campaign.slot.{action}"
    try:
        async with tenant_transaction(session, t, w):
            if not await _replayed(session, t, audit_action, key, campaign_id):
                campaign = await load_campaign(session, t, w, campaign_id)
                slot = (
                    await session.execute(
                        text(
                            f"SELECT {_SLOT_COLUMNS} FROM campaign_plans WHERE id = :id "  # noqa: S608
                            "AND campaign_id = :c AND tenant_id = :t AND workspace_id = :w "
                            "FOR UPDATE"
                        ),
                        {"id": slot_id, "c": campaign_id, "t": t, "w": w},
                    )
                ).one_or_none()
                if slot is None:
                    raise CampaignError("slot_not_found", 404)
                if slot.version != version:
                    raise CampaignError("version_conflict")
                if slot.status not in SLOT_EDITABLE:
                    raise CampaignError("invalid_state")
                if action == "skip":
                    await session.execute(
                        text(
                            "UPDATE campaign_plans SET status = 'skipped', error_code = 'manual', "
                            "version = version + 1, updated_at = now() WHERE id = :id "
                            "AND tenant_id = :t AND workspace_id = :w"
                        ),
                        {"id": slot_id, "t": t, "w": w},
                    )
                else:
                    if planned_at is None or planned_at.tzinfo is None:
                        raise CampaignError("planned_at_requires_timezone", 422)
                    if planned_at <= datetime.now(UTC):
                        raise CampaignError("planned_at_in_past", 422)
                    day = planned_at.date()
                    if day < campaign.start_date or (
                        campaign.end_date is not None and day > campaign.end_date
                    ):
                        raise CampaignError("planned_at_outside_campaign", 422)
                    await session.execute(
                        text(
                            "UPDATE campaign_plans SET planned_at = :at, version = version + 1, "
                            "updated_at = now() WHERE id = :id AND tenant_id = :t "
                            "AND workspace_id = :w"
                        ),
                        {"at": planned_at, "id": slot_id, "t": t, "w": w},
                    )
                await _audit(session, t, w, auth.user_id, audit_action, campaign_id, key)
    except IntegrityError as exc:  # unique (campaign, channel, planned_at)
        raise CampaignError("slot_conflict") from exc
    async with tenant_transaction(session, t, w):
        row = (
            await session.execute(
                text(
                    f"SELECT {_SLOT_COLUMNS} FROM campaign_plans WHERE id = :id "  # noqa: S608
                    "AND tenant_id = :t AND workspace_id = :w"
                ),
                {"id": slot_id, "t": t, "w": w},
            )
        ).one()
    return _slot_view(row)


async def top_up_slots(
    session: AsyncSession, t: UUID, w: UUID, campaign_id: UUID, *, now: datetime | None = None
) -> int:
    """Insert missing plan slots for the look-ahead window (inside a tenant transaction).

    Idempotent per (campaign, channel, planned_at); existing slots, including skipped ones, are
    never recreated or altered. Returns the number of new slots.
    """
    now = now or datetime.now(UTC)
    campaign = _campaign_view(await load_campaign(session, t, w, campaign_id))
    policy = _policy_view(await load_policy(session, t, w, campaign_id))
    specs = generate_slots(
        start_date=campaign["start_date"],
        end_date=campaign["end_date"],
        channels=campaign["channels"],
        cadence=campaign["cadence"],
        themes=campaign["themes"],
        window_start=now,
        window_end=now + timedelta(days=policy["lookahead_days"]),
    )
    created = 0
    for spec in specs:
        result = await session.execute(
            text(
                "INSERT INTO campaign_plans (id, tenant_id, workspace_id, campaign_id, channel, "
                "planned_at, format, theme) VALUES (:id, :t, :w, :c, :ch, :at, :f, :th) "
                "ON CONFLICT (tenant_id, campaign_id, channel, planned_at) DO NOTHING"
            ),
            {
                "id": uuid4(), "t": t, "w": w, "c": campaign_id, "ch": spec.channel,
                "at": spec.planned_at, "f": spec.format, "th": spec.theme,
            },
        )  # fmt: skip
        created += result.rowcount
    return created


# ---------------------------------------------------------------------------- strategy
async def request_strategy(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    campaign_id: UUID,
    key: str,
) -> UUID:
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    t, w = tenant_id, workspace_id
    profile = PROFILES["marketing.director"]
    run_key = f"campaign-strategy:{key}"
    async with tenant_transaction(session, t, w):
        campaign = await load_campaign(session, t, w, campaign_id)
        if campaign.status == "archived":
            raise CampaignError("invalid_state")
        run_input = {"product_id": str(campaign.product_id), "campaign_id": str(campaign_id)}
        created = (
            await session.execute(
                text(
                    "INSERT INTO agent_runs (id, tenant_id, workspace_id, agent_key, "
                    "profile_version, product_id, input, requested_by_user_id, requester_issuer, "
                    "requester_subject, idempotency_key) VALUES (:id, :t, :w, :a, :pv, :p, "
                    "CAST(:i AS jsonb), :u, :iss, :sub, :k) "
                    "ON CONFLICT (tenant_id, idempotency_key) DO NOTHING RETURNING id"
                ),
                {
                    "id": uuid4(),
                    "t": t,
                    "w": w,
                    "a": profile.key,
                    "pv": profile.version,
                    "p": campaign.product_id,
                    "i": json.dumps(run_input),
                    "u": auth.user_id,
                    "iss": identity.issuer,
                    "sub": identity.subject,
                    "k": run_key,
                },
            )  # fmt: skip
        ).one_or_none()
        if created is None:
            existing = (
                await session.execute(
                    text(
                        "SELECT id, input, workspace_id FROM agent_runs "
                        "WHERE tenant_id = :t AND idempotency_key = :k"
                    ),
                    {"t": t, "k": run_key},
                )
            ).one()
            if existing.workspace_id != w or _json(existing.input) != run_input:
                raise CampaignError("idempotency_conflict")
            run_id = existing.id
        else:
            run_id = created.id
            await write_audit_event(
                session,
                tenant_id=t,
                workspace_id=w,
                actor_user_id=auth.user_id,
                action="agent.run.requested",
                resource_type="agent_run",
                resource_id=run_id,
                idempotency_key=run_key,
            )
    try:
        await enqueue_job(
            session,
            t,
            w,
            "agent.run",
            {"run_id": str(run_id)},
            f"agent-run:{run_id}",
            max_attempts=1,
        )
    except InvalidJobError as exc:
        raise CampaignError("job_invalid", 500) from exc
    return run_id


# ---------------------------------------------------------------------------- performance
async def load_observations(
    session: AsyncSession, t: UUID, w: UUID, campaign_id: UUID
) -> list[Any]:
    """Latest metric observation per campaign publication (call inside a tenant transaction)."""
    return list(
        (
            await session.execute(
                text(
                    "SELECT s.id AS slot_id, s.channel, s.theme, p.status AS publication_status, "
                    "o.metrics, o.collected_at FROM campaign_plans s "
                    "JOIN publications p ON p.id = s.publication_id AND p.tenant_id = s.tenant_id "
                    "AND p.workspace_id = s.workspace_id "
                    "LEFT JOIN LATERAL (SELECT metrics, collected_at FROM metric_observations m "
                    "WHERE m.publication_id = p.id AND m.tenant_id = p.tenant_id "
                    "ORDER BY m.collected_at DESC LIMIT 1) o ON true "
                    "WHERE s.tenant_id = :t AND s.workspace_id = :w AND s.campaign_id = :c "
                    "AND s.publication_id IS NOT NULL"
                ),
                {"t": t, "w": w, "c": campaign_id},
            )
        ).all()
    )


def aggregate_performance(rows: list[Any], targets: dict[str, int]) -> dict[str, Any]:
    def bucket() -> dict[str, Any]:
        return {"posts": 0, "posts_with_metrics": 0, **dict.fromkeys(COLLECTED_METRICS, 0)}

    totals, by_channel, by_theme = bucket(), defaultdict(bucket), defaultdict(bucket)
    for row in rows:
        metrics = _json(row.metrics) if row.metrics is not None else None
        for target in (totals, by_channel[row.channel], by_theme[row.theme]):
            target["posts"] += 1
            if isinstance(metrics, dict):
                target["posts_with_metrics"] += 1
                for name in COLLECTED_METRICS:
                    value = metrics.get(name)
                    if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
                        target[name] += value
    for section in (totals, *by_channel.values(), *by_theme.values()):
        section["engagement"] = sum(section[name] for name in COLLECTED_METRICS)
        n = section["posts_with_metrics"]
        section["mean_engagement"] = round(section["engagement"] / n, 2) if n else None
    progress = {
        name: {
            "target": target,
            "actual": totals[name],
            "ratio": round(totals[name] / target, 4),
        }
        for name, target in targets.items()
        if name in COLLECTED_METRICS
    }
    return {
        "data_sufficient": totals["posts_with_metrics"] > 0,
        "source": "metric_observations",
        "totals": totals,
        "by_channel": dict(by_channel),
        "by_theme": dict(by_theme),
        "targets": progress,
    }


async def get_performance(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    campaign_id: UUID,
) -> dict[str, Any]:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        campaign = _campaign_view(
            await load_campaign(session, tenant_id, workspace_id, campaign_id)
        )
        rows = await load_observations(session, tenant_id, workspace_id, campaign_id)
    return {
        "campaign_id": campaign_id,
        **aggregate_performance(rows, campaign["success_metrics"]),
    }


async def performance_for_agent(context: RunContext) -> ToolResult:
    """Tool for the Marketing Director: aggregates only, no raw publication content."""
    campaign_id = UUID(str(context.input["campaign_id"]))
    t, w = context.tenant_id, context.workspace_id
    async with context.session_factory() as session:
        async with tenant_transaction(session, t, w):
            rows = await load_observations(session, t, w, campaign_id)
            # Include other campaigns of the product so a new campaign still has history.
            history = (
                await session.execute(
                    text(
                        "SELECT count(*) AS n FROM metric_observations m JOIN publications p "
                        "ON p.id = m.publication_id AND p.tenant_id = m.tenant_id "
                        "WHERE m.tenant_id = :t AND m.workspace_id = :w"
                    ),
                    {"t": t, "w": w},
                )
            ).scalar_one()
    data = aggregate_performance(rows, {})
    data["workspace_observations"] = int(history)
    return ToolResult(
        data,
        {"data_sufficient": data["data_sufficient"], "posts": data["totals"]["posts"]},
    )
