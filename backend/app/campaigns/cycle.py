"""Autonomous campaign cycle (``campaign.cycle``): bounded, idempotent, policy-gated, audited.

One cycle advances every plan slot by at most one stage per pass:

    planned --(Content Agent run)--> drafted --(policy / human approval)--> approved
        --(publishing service)--> scheduled --(publication result)--> published

Safety properties:
- a lease (``next_cycle_at``) is claimed atomically, so concurrent deliveries never overlap;
- each cycle is recorded once per ``cycle_key`` (replays are no-ops) and each slot transition
  is a compare-and-set on the previous status with its own audit event;
- emergency stops are checked up front and fail closed (``ai`` gates drafting, ``publishing``
  gates scheduling);
- the Content Agent, approval and publishing services are called, never re-implemented;
- the campaign auto-pauses on repeated failures, QA failures above the policy threshold or a
  revoked accountable user.
"""

import json
import logging
from collections import Counter
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.agents.runtime import IDENTITY_AUDIENCE
from app.campaigns import service
from app.campaigns.planning import (
    AutopilotInput,
    Observation,
    autopilot_reasons,
    engagement_of,
    evaluate_themes,
)
from app.content import service as content_service
from app.core.audit import write_audit_event
from app.core.authentication import IdentityPrincipal
from app.core.authorization import (
    AuthorizationDeniedError,
    Permission,
    authorize_membership,
)
from app.core.config import Settings
from app.core.emergency import is_stopped
from app.core.jobs import JobContext, enqueue_job, register_handler
from app.core.tenancy import RUNTIME_DATABASE_ROLE, tenant_transaction
from app.models import StopCapability

logger = logging.getLogger("aura.campaigns")

MAX_SLOT_ATTEMPTS = 2
MAX_SLOTS_PER_CYCLE = 100
MISSED_AFTER = timedelta(hours=24)
_SLOT_COLUMNS = frozenset(
    {
        "agent_run_id",
        "generation_seq",
        "attempts",
        "content_asset_id",
        "publication_id",
        "error_code",
    }
)

GenerateFn = Callable[..., Awaitable[UUID]]
PublishFn = Callable[..., Awaitable[Any]]


@dataclass
class CycleContext:
    session_factory: async_sessionmaker[AsyncSession]
    settings: Settings
    tenant_id: UUID
    workspace_id: UUID
    campaign_id: UUID
    cycle_key: str
    generate: GenerateFn | None = None
    publish: PublishFn | None = None
    now: datetime = field(default_factory=lambda: datetime.now(UTC))


async def default_generate(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    body: dict[str, Any],
    key: str,
) -> UUID:
    """Existing content generation service (authorizes, validates, creates the run and job)."""
    from app.api.routes.content import GenerateBody, _generate

    return await _generate(
        session, identity, tenant_id, workspace_id, product_id, GenerateBody(**body), key
    )


# ---------------------------------------------------------------------------- helpers
async def _stopped(cx: CycleContext, capability: StopCapability) -> bool:
    try:
        async with cx.session_factory() as session:
            return await is_stopped(session, cx.tenant_id, capability)
    except Exception:
        return True  # unknown state is stopped


async def _advance(
    cx: CycleContext,
    actor: UUID,
    slot_id: UUID,
    expected: str,
    new_status: str | None,
    action: str,
    **columns: Any,
) -> bool:
    """Compare-and-set a slot transition with its audit event in one transaction."""
    assert set(columns) <= _SLOT_COLUMNS  # noqa: S101 - internal invariant on column names
    assignments = "".join(f", {name} = :{name}" for name in columns)
    status = ", status = :new_status" if new_status else ""
    async with cx.session_factory() as session:
        async with tenant_transaction(session, cx.tenant_id, cx.workspace_id):
            result = await session.execute(
                text(
                    f"UPDATE campaign_plans SET version = version + 1, updated_at = now()"  # noqa: S608
                    f"{status}{assignments} WHERE id = :id AND tenant_id = :t "
                    f"AND workspace_id = :w AND status = :expected"
                ),
                {
                    "id": slot_id, "t": cx.tenant_id, "w": cx.workspace_id,
                    "expected": expected, "new_status": new_status, **columns,
                },
            )  # fmt: skip
            if result.rowcount != 1:
                return False
            await write_audit_event(
                session,
                tenant_id=cx.tenant_id,
                workspace_id=cx.workspace_id,
                actor_user_id=actor,
                action=action,
                resource_type="campaign",
                resource_id=cx.campaign_id,
                idempotency_key=f"slot:{slot_id}:{action}:{columns.get('generation_seq', '')}:"
                f"{columns.get('attempts', '')}",
            )
    return True


async def _pause(cx: CycleContext, actor: UUID, reason: str) -> None:
    async with cx.session_factory() as session:
        async with tenant_transaction(session, cx.tenant_id, cx.workspace_id):
            result = await session.execute(
                text(
                    "UPDATE campaigns SET status = 'paused', paused_reason = :r, "
                    "version = version + 1, updated_at = now() WHERE id = :id AND tenant_id = :t "
                    "AND workspace_id = :w AND status = 'active'"
                ),
                {"r": reason, "id": cx.campaign_id, "t": cx.tenant_id, "w": cx.workspace_id},
            )
            if result.rowcount == 1:
                await write_audit_event(
                    session,
                    tenant_id=cx.tenant_id,
                    workspace_id=cx.workspace_id,
                    actor_user_id=actor,
                    action="campaign.auto_paused",
                    resource_type="campaign",
                    resource_id=cx.campaign_id,
                    idempotency_key=f"auto-pause:{cx.campaign_id}:{cx.cycle_key}",
                )


# ---------------------------------------------------------------------------- the cycle
async def run_cycle(cx: CycleContext) -> dict[str, Any]:
    t, w, cid = cx.tenant_id, cx.workspace_id, cx.campaign_id
    # Claim the lease and load state in one transaction; a replayed cycle_key is a no-op.
    async with cx.session_factory() as session:
        async with tenant_transaction(session, t, w):
            try:
                campaign = service._campaign_view(await service.load_campaign(session, t, w, cid))
            except service.CampaignError:
                return {"outcome": "skipped", "reason": "campaign_not_found"}
            if campaign["status"] != "active":
                return {"outcome": "skipped", "reason": "not_active"}
            seen = (
                await session.execute(
                    text(
                        "SELECT 1 FROM campaign_cycles WHERE tenant_id = :t AND campaign_id = :c "
                        "AND cycle_key = :k"
                    ),
                    {"t": t, "c": cid, "k": cx.cycle_key},
                )
            ).first()
            if seen is not None:
                return {"outcome": "skipped", "reason": "replayed_cycle"}
            lease = await session.execute(
                text(
                    "UPDATE campaigns SET next_cycle_at = :next WHERE id = :id AND tenant_id = :t "
                    "AND workspace_id = :w AND status = 'active' "
                    "AND (next_cycle_at IS NULL OR next_cycle_at <= :now)"
                ),
                {
                    "next": cx.now + timedelta(minutes=campaign["cycle_interval_minutes"]),
                    "now": cx.now, "id": cid, "t": t, "w": w,
                },
            )  # fmt: skip
            if lease.rowcount != 1:
                return {"outcome": "skipped", "reason": "not_due"}
            policy = service._policy_view(await service.load_policy(session, t, w, cid))
            owner = (
                await session.execute(
                    text(
                        "SELECT owner_user_id, owner_issuer, owner_subject FROM campaigns "
                        "WHERE id = :id AND tenant_id = :t AND workspace_id = :w"
                    ),
                    {"id": cid, "t": t, "w": w},
                )
            ).one()
    identity = IdentityPrincipal(
        subject=owner.owner_subject, issuer=owner.owner_issuer, audience=IDENTITY_AUDIENCE
    )
    actor: UUID = owner.owner_user_id
    summary: Counter[str] = Counter()
    reasoning: list[dict[str, Any]] = []
    now = cx.now

    ai_stopped = await _stopped(cx, StopCapability.AI)
    publishing_stopped = await _stopped(cx, StopCapability.PUBLISHING)
    summary["ai_stopped"] = int(ai_stopped)
    summary["publishing_stopped"] = int(publishing_stopped)
    pause_reason: str | None = None

    try:
        # Accountable user must still hold workspace:write (fail closed).
        async with cx.session_factory() as session:
            await authorize_membership(session, identity, t, w, Permission.WORKSPACE_WRITE)

        reasoning = await _analytics_step(cx, campaign, actor)
        async with cx.session_factory() as session:
            async with tenant_transaction(session, t, w):
                summary["slots_created"] = await service.top_up_slots(session, t, w, cid, now=now)
        slots = await _load_slots(cx, policy["lookahead_days"])
        drafts_started = 0
        for slot in slots:
            try:
                drafts_started += await _process_slot(
                    cx, campaign, policy, identity, actor, slot, summary,
                    ai_stopped, publishing_stopped, drafts_started,
                )  # fmt: skip
            except AuthorizationDeniedError:
                raise
            except Exception:
                logger.warning(
                    "campaign slot failed",
                    extra={"campaign_id": str(cid), "slot_id": str(slot.id)},
                )
                summary["failures"] += 1
    except AuthorizationDeniedError:
        pause_reason = "owner_access_revoked"

    return await _finish(cx, campaign, policy, actor, summary, reasoning, pause_reason)


async def _load_slots(cx: CycleContext, lookahead_days: int) -> list[Any]:
    async with cx.session_factory() as session:
        async with tenant_transaction(session, cx.tenant_id, cx.workspace_id):
            return list(
                (
                    await session.execute(
                        text(
                            "SELECT id, channel, planned_at, format, theme, status, agent_run_id, "
                            "generation_seq, attempts, content_asset_id, publication_id "
                            "FROM campaign_plans WHERE tenant_id = :t AND workspace_id = :w "
                            "AND campaign_id = :c AND (status = 'scheduled' OR "
                            "(status IN ('planned','drafted','approved') AND planned_at <= :end)) "
                            "ORDER BY planned_at, channel LIMIT :n"
                        ),
                        {
                            "t": cx.tenant_id, "w": cx.workspace_id, "c": cx.campaign_id,
                            "end": cx.now + timedelta(days=lookahead_days),
                            "n": MAX_SLOTS_PER_CYCLE,
                        },
                    )
                ).all()
            )  # fmt: skip


async def _analytics_step(
    cx: CycleContext, campaign: dict[str, Any], actor: UUID
) -> list[dict[str, Any]]:
    """Deterministic evaluator: re-weights themes from collected engagement and records why."""
    async with cx.session_factory() as session:
        async with tenant_transaction(session, cx.tenant_id, cx.workspace_id):
            rows = await service.load_observations(
                session, cx.tenant_id, cx.workspace_id, cx.campaign_id
            )
            observations = [
                Observation(r.theme, r.channel, engagement_of(service._json(r.metrics)))
                for r in rows
                if r.metrics is not None
            ]
            themes, reasoning = evaluate_themes(campaign["themes"], observations)
            if themes != campaign["themes"] and any(
                item.get("decision") in {"down_weight", "up_weight"} for item in reasoning
            ):
                await session.execute(
                    text(
                        "UPDATE campaigns SET themes = CAST(:themes AS jsonb), "
                        "version = version + 1, updated_at = now() WHERE id = :id "
                        "AND tenant_id = :t AND workspace_id = :w"
                    ),
                    {
                        "themes": json.dumps(themes), "id": cx.campaign_id,
                        "t": cx.tenant_id, "w": cx.workspace_id,
                    },
                )  # fmt: skip
                await write_audit_event(
                    session,
                    tenant_id=cx.tenant_id,
                    workspace_id=cx.workspace_id,
                    actor_user_id=actor,
                    action="campaign.themes.adjusted",
                    resource_type="campaign",
                    resource_id=cx.campaign_id,
                    idempotency_key=f"themes:{cx.campaign_id}:{cx.cycle_key}",
                )
    return reasoning


async def _process_slot(
    cx: CycleContext,
    campaign: dict[str, Any],
    policy: dict[str, Any],
    identity: IdentityPrincipal,
    actor: UUID,
    slot: Any,
    summary: Counter[str],
    ai_stopped: bool,
    publishing_stopped: bool,
    drafts_started: int,
) -> int:
    """Advance one slot by one stage; returns 1 when a new draft run was started."""
    level = policy["autonomy_level"]

    if slot.status == "planned":
        if slot.planned_at < cx.now - MISSED_AFTER and slot.agent_run_id is None:
            await _advance(cx, actor, slot.id, "planned", "skipped", "campaign.slot.skipped",
                           error_code="missed")  # fmt: skip
            summary["missed"] += 1
            return 0
        if slot.agent_run_id is not None:
            await _reconcile_run(cx, actor, slot, summary)
            return 0
        if level == "manual" or ai_stopped:
            return 0
        if drafts_started >= cx.settings.campaign_max_drafts_per_cycle:
            return 0
        return await _start_draft(cx, campaign, identity, actor, slot, summary)

    if slot.status == "drafted":
        await _handle_drafted(cx, policy, identity, actor, slot, summary)
        return 0

    if slot.status == "approved":
        if level != "manual" and not publishing_stopped:
            await _schedule(cx, identity, actor, slot, summary)
        return 0

    if slot.status == "scheduled":
        await _reconcile_publication(cx, actor, slot, summary)
    return 0


async def _start_draft(
    cx: CycleContext,
    campaign: dict[str, Any],
    identity: IdentityPrincipal,
    actor: UUID,
    slot: Any,
    summary: Counter[str],
) -> int:
    seq = slot.generation_seq + 1
    brief_parts = [
        f"Theme: {slot.theme}",
        "Key messages: " + "; ".join(campaign["key_messages"]),
        f"Audience: {campaign['audience_notes'] or 'not specified'}",
    ]
    body = {
        "channel": slot.channel,
        "format": slot.format,
        "goal": f"{campaign['objective']} campaign '{campaign['name']}': {slot.theme}"[:500],
        "brief": "\n".join(brief_parts)[:4000],
        "count": 1,
    }
    generate = cx.generate or default_generate
    async with cx.session_factory() as session:
        run_id = await generate(
            session, identity, cx.tenant_id, cx.workspace_id, campaign["product_id"], body,
            f"campaign-slot:{slot.id}:{seq}",
        )  # fmt: skip
    await _advance(
        cx, actor, slot.id, "planned", None, "campaign.slot.draft_requested",
        agent_run_id=run_id, generation_seq=seq,
    )  # fmt: skip
    summary["drafts_started"] += 1
    return 1


async def _reconcile_run(cx: CycleContext, actor: UUID, slot: Any, summary: Counter[str]) -> None:
    async with cx.session_factory() as session:
        async with tenant_transaction(session, cx.tenant_id, cx.workspace_id):
            run = (
                await session.execute(
                    text(
                        "SELECT status, error_code FROM agent_runs WHERE id = :id "
                        "AND tenant_id = :t AND workspace_id = :w"
                    ),
                    {"id": slot.agent_run_id, "t": cx.tenant_id, "w": cx.workspace_id},
                )
            ).one_or_none()
            asset = None
            if run is not None and run.status == "succeeded":
                asset = (
                    await session.execute(
                        text(
                            "SELECT id FROM content_assets WHERE created_by_run = :r "
                            "AND tenant_id = :t AND workspace_id = :w ORDER BY created_at LIMIT 1"
                        ),
                        {"r": slot.agent_run_id, "t": cx.tenant_id, "w": cx.workspace_id},
                    )
                ).one_or_none()
    if run is None or run.status in ("queued", "running"):
        summary["draft_pending"] += 1
        return
    if run.status == "succeeded" and asset is not None:
        await _advance(
            cx, actor, slot.id, "planned", "drafted", "campaign.slot.drafted",
            content_asset_id=asset.id, agent_run_id=None, error_code=None,
        )  # fmt: skip
        summary["drafted"] += 1
        return
    code = run.error_code or "no_asset"
    if code == "emergency_stop":  # not a failure: retry once the stop is lifted
        await _advance(
            cx, actor, slot.id, "planned", None, "campaign.slot.draft_deferred",
            agent_run_id=None, error_code=code,
        )  # fmt: skip
        summary["deferred"] += 1
        return
    attempts = slot.attempts + 1
    terminal = attempts >= MAX_SLOT_ATTEMPTS
    await _advance(
        cx, actor, slot.id, "planned", "skipped" if terminal else None,
        "campaign.slot.draft_failed", agent_run_id=None, attempts=attempts, error_code=code[:80],
    )  # fmt: skip
    summary["failures"] += 1


async def _asset_state(cx: CycleContext, asset_id: UUID) -> tuple[Any, list[str]]:
    async with cx.session_factory() as session:
        async with tenant_transaction(session, cx.tenant_id, cx.workspace_id):
            asset = (
                await session.execute(
                    text(
                        "SELECT status, qa_status, current_version_id FROM content_assets "
                        "WHERE id = :id AND tenant_id = :t AND workspace_id = :w"
                    ),
                    {"id": asset_id, "t": cx.tenant_id, "w": cx.workspace_id},
                )
            ).one_or_none()
            claims: list[str] = []
            if asset is not None and asset.current_version_id is not None:
                claims = [
                    r.status
                    for r in (
                        await session.execute(
                            text(
                                "SELECT status FROM content_claims WHERE version_id = :v "
                                "AND tenant_id = :t AND workspace_id = :w"
                            ),
                            {
                                "v": asset.current_version_id,
                                "t": cx.tenant_id,
                                "w": cx.workspace_id,
                            },
                        )  # fmt: skip
                    ).all()
                ]
    return asset, claims


async def _handle_drafted(
    cx: CycleContext,
    policy: dict[str, Any],
    identity: IdentityPrincipal,
    actor: UUID,
    slot: Any,
    summary: Counter[str],
) -> None:
    t, w = cx.tenant_id, cx.workspace_id
    asset, claims = await _asset_state(cx, slot.content_asset_id)
    if asset is None or asset.status in ("archived", "rejected"):
        await _advance(
            cx, actor, slot.id, "drafted", "skipped", "campaign.slot.skipped",
            error_code=f"content_{asset.status if asset else 'missing'}",
        )  # fmt: skip
        return
    if asset.status in ("approved", "scheduled", "published"):
        await _advance(cx, actor, slot.id, "drafted", "approved", "campaign.slot.approved")
        summary["approved"] += 1
        return
    if asset.qa_status == "fail":
        if await _advance(
            cx, actor, slot.id, "drafted", "skipped", "campaign.slot.skipped",
            error_code="qa_failed",
        ):  # fmt: skip
            async with cx.session_factory() as session:
                async with tenant_transaction(session, t, w):
                    await session.execute(
                        text(
                            "UPDATE campaigns SET qa_fail_count = qa_fail_count + 1 "
                            "WHERE id = :id AND tenant_id = :t AND workspace_id = :w"
                        ),
                        {"id": cx.campaign_id, "t": t, "w": w},
                    )
            summary["qa_failed"] += 1
        return
    if asset.qa_status in (None, "pending") or policy["autonomy_level"] == "manual":
        return
    # assisted and autopilot: hand the draft to the human review queue
    if asset.status == "draft":
        async with cx.session_factory() as session:
            await content_service.system_submit_for_review(
                session, t, w, slot.content_asset_id, actor_user_id=actor,
                key=f"campaign-slot:{slot.id}:submit",
            )  # fmt: skip
        summary["submitted"] += 1
    if policy["autonomy_level"] != "autopilot":
        return
    async with cx.session_factory() as session:
        async with tenant_transaction(session, t, w):
            approved_today = (
                await session.execute(
                    text(
                        "SELECT count(*) FROM campaign_plans WHERE tenant_id = :t "
                        "AND workspace_id = :w AND campaign_id = :c AND channel = :ch "
                        "AND (planned_at AT TIME ZONE 'UTC')::date = "
                        "(CAST(:at AS timestamptz) AT TIME ZONE 'UTC')::date "
                        "AND status IN ('approved','scheduled','published') AND id <> :id"
                    ),
                    {
                        "t": t,
                        "w": w,
                        "c": cx.campaign_id,
                        "ch": slot.channel,
                        "at": slot.planned_at,
                        "id": slot.id,
                    },
                )  # fmt: skip
            ).scalar_one()
    reasons = autopilot_reasons(
        AutopilotInput(
            qa_status=asset.qa_status,
            claim_statuses=claims,
            channel=slot.channel,
            allowed_channels=policy["allowed_channels"],
            approved_today_on_channel=int(approved_today),
            daily_cap=policy["daily_cap_per_channel"],
        )
    )
    async with cx.session_factory() as session:
        if reasons:
            await content_service.record_policy_denial(
                session, t, w, asset.current_version_id, reasons
            )
            summary["autopilot_denied"] += 1
            return
        await content_service.autopilot_approve(
            session, t, w, slot.content_asset_id, accountable_user_id=actor,
            reasons=["autopilot_policy_satisfied"], key=f"campaign-slot:{slot.id}:approve",
        )  # fmt: skip
    await _advance(cx, actor, slot.id, "drafted", "approved", "campaign.slot.approved")
    summary["auto_approved"] += 1


async def _schedule(
    cx: CycleContext, identity: IdentityPrincipal, actor: UUID, slot: Any, summary: Counter[str]
) -> None:
    if cx.publish is None:
        return
    async with cx.session_factory() as session:
        async with tenant_transaction(session, cx.tenant_id, cx.workspace_id):
            channel = (
                await session.execute(
                    text(
                        "SELECT id FROM channel_connections WHERE tenant_id = :t "
                        "AND workspace_id = :w AND provider = :p AND status = 'active' "
                        "ORDER BY created_at, id LIMIT 1"
                    ),
                    {"t": cx.tenant_id, "w": cx.workspace_id, "p": slot.channel},
                )
            ).one_or_none()
    if channel is None:  # blog/email or not connected: waits for a human, not a failure
        summary["no_active_channel"] += 1
        return
    async with cx.session_factory() as session:
        publication = await cx.publish(
            session, identity, cx.tenant_id, cx.workspace_id, slot.content_asset_id, channel.id,
            slot.planned_at, f"campaign-slot:{slot.id}:publish",
        )  # fmt: skip
    await _advance(
        cx, actor, slot.id, "approved", "scheduled", "campaign.slot.scheduled",
        publication_id=publication.id, error_code=None,
    )  # fmt: skip
    summary["scheduled"] += 1


async def _reconcile_publication(
    cx: CycleContext, actor: UUID, slot: Any, summary: Counter[str]
) -> None:
    async with cx.session_factory() as session:
        async with tenant_transaction(session, cx.tenant_id, cx.workspace_id):
            publication = (
                await session.execute(
                    text(
                        "SELECT status, error_code FROM publications WHERE id = :id "
                        "AND tenant_id = :t AND workspace_id = :w"
                    ),
                    {"id": slot.publication_id, "t": cx.tenant_id, "w": cx.workspace_id},
                )
            ).one_or_none()
    if publication is None:
        return
    if publication.status == "published":
        await _advance(cx, actor, slot.id, "scheduled", "published", "campaign.slot.published")
        summary["published"] += 1
    elif publication.status in ("failed", "blocked"):
        await _advance(
            cx, actor, slot.id, "scheduled", "skipped", "campaign.slot.publish_failed",
            error_code=(publication.error_code or f"publication_{publication.status}")[:80],
        )  # fmt: skip
        summary["failures"] += 1
    elif publication.status == "cancelled":
        await _advance(
            cx, actor, slot.id, "scheduled", "skipped", "campaign.slot.skipped",
            error_code="publication_cancelled",
        )  # fmt: skip


async def _finish(
    cx: CycleContext,
    campaign: dict[str, Any],
    policy: dict[str, Any],
    actor: UUID,
    summary: Counter[str],
    reasoning: list[dict[str, Any]],
    pause_reason: str | None,
) -> dict[str, Any]:
    t, w, cid = cx.tenant_id, cx.workspace_id, cx.campaign_id
    failed = summary["failures"] > 0
    async with cx.session_factory() as session:
        async with tenant_transaction(session, t, w):
            row = (
                await session.execute(
                    text(
                        "UPDATE campaigns SET consecutive_failures = "
                        "CASE WHEN CAST(:failed AS boolean) THEN consecutive_failures + 1 "
                        "ELSE 0 END, last_cycle_at = now(), "
                        "next_cycle_at = :next, updated_at = now() WHERE id = :id "
                        "AND tenant_id = :t AND workspace_id = :w "
                        "RETURNING consecutive_failures, qa_fail_count, end_date"
                    ),
                    {
                        "failed": failed,
                        "next": cx.now + timedelta(minutes=campaign["cycle_interval_minutes"]),
                        "id": cid,
                        "t": t,
                        "w": w,
                    },
                )
            ).one()
            if pause_reason is None:
                if row.consecutive_failures >= policy["max_consecutive_failures"]:
                    pause_reason = "repeated_failures"
                elif row.qa_fail_count >= policy["qa_fail_threshold"]:
                    pause_reason = "qa_fail_threshold"
            outcome = "paused" if pause_reason else ("failed" if failed else "completed")
            await session.execute(
                text(
                    "INSERT INTO campaign_cycles (id, tenant_id, workspace_id, campaign_id, "
                    "cycle_key, outcome, summary, reasoning) VALUES (gen_random_uuid(), :t, :w, "
                    ":c, :k, :o, CAST(:s AS jsonb), CAST(:r AS jsonb)) "
                    "ON CONFLICT (tenant_id, campaign_id, cycle_key) DO NOTHING"
                ),
                {
                    "t": t, "w": w, "c": cid, "k": cx.cycle_key, "o": outcome,
                    "s": json.dumps(dict(summary)), "r": json.dumps(reasoning),
                },
            )  # fmt: skip
            if pause_reason is None and row.end_date is not None and row.end_date < cx.now.date():
                open_slots = (
                    await session.execute(
                        text(
                            "SELECT count(*) FROM campaign_plans WHERE tenant_id = :t "
                            "AND workspace_id = :w AND campaign_id = :c "
                            "AND status IN ('planned','drafted','approved','scheduled')"
                        ),
                        {"t": t, "w": w, "c": cid},
                    )
                ).scalar_one()
                if open_slots == 0:
                    await session.execute(
                        text(
                            "UPDATE campaigns SET status = 'completed', version = version + 1 "
                            "WHERE id = :id AND tenant_id = :t AND workspace_id = :w "
                            "AND status = 'active'"
                        ),
                        {"id": cid, "t": t, "w": w},
                    )
                    await write_audit_event(
                        session, tenant_id=t, workspace_id=w, actor_user_id=actor,
                        action="campaign.completed", resource_type="campaign", resource_id=cid,
                        idempotency_key=f"completed:{cid}",
                    )  # fmt: skip
                    outcome = "completed"
    if pause_reason:
        await _pause(cx, actor, pause_reason)
    return {"outcome": outcome, "summary": dict(summary), "paused_reason": pause_reason}


# ---------------------------------------------------------------------------- beat sweeper
async def sweep_campaigns(
    session_factory: async_sessionmaker[AsyncSession], settings: Settings
) -> int:
    """Beat entry point: enqueue one ``campaign.cycle`` job per due campaign.

    Discovery uses the SECURITY DEFINER ``due_campaigns`` function (identifiers only); the job
    idempotency key buckets time by the campaign's interval so beat retries never duplicate.
    """
    async with session_factory() as session:
        async with session.begin():
            await session.execute(text(f"SET LOCAL ROLE {RUNTIME_DATABASE_ROLE}"))
            rows = (
                await session.execute(
                    text(
                        "SELECT campaign_id, tenant_id, workspace_id, interval_minutes "
                        "FROM due_campaigns(:n)"
                    ),
                    {"n": settings.campaign_sweep_batch},
                )
            ).all()
    epoch_minutes = int(datetime.now(UTC).timestamp() // 60)
    for row in rows:
        bucket = epoch_minutes // max(row.interval_minutes, 1)
        key = f"campaign-cycle:{row.campaign_id}:{bucket}"
        async with session_factory() as session:
            await enqueue_job(
                session,
                row.tenant_id,
                row.workspace_id,
                "campaign.cycle",
                {"campaign_id": str(row.campaign_id), "cycle_key": key[:160]},
                key,
                max_attempts=2,
            )
    return len(rows)


@register_handler("campaign.cycle", capability=StopCapability.JOBS, max_attempts=2)
async def handle_campaign_cycle(context: JobContext) -> None:
    from app.core.config import get_settings
    from app.publishing.handlers import open_deps
    from app.publishing.service import create_publication

    async with open_deps(context) as deps:

        async def publish(session, identity, t, w, content_id, channel_id, at, key):
            view, _ = await create_publication(
                session, deps, identity, t, w, content_id, channel_id, at, key
            )
            return view

        await run_cycle(
            CycleContext(
                session_factory=context.session_factory,
                settings=get_settings(),
                tenant_id=context.tenant_id,
                workspace_id=context.workspace_id,
                campaign_id=UUID(str(context.payload["campaign_id"])),
                cycle_key=str(context.payload["cycle_key"]),
                publish=publish,
            )
        )
