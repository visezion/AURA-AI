from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.tenancy import tenant_transaction


class EntitlementDeniedError(Exception):
    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


class IdempotencyConflictError(Exception):
    pass


class QuotaReservationDecision(BaseModel):
    model_config = ConfigDict(frozen=True)

    reservation_id: UUID
    entitlement_key: str
    quantity: int
    limit: int | None
    consumed: int
    reserved: int
    remaining: int | None
    idempotent_replay: bool = False


async def reserve_quota(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    entitlement_key: str,
    quantity: int,
    idempotency_key: str,
    *,
    ttl: timedelta = timedelta(minutes=15),
) -> QuotaReservationDecision:
    if quantity <= 0:
        raise ValueError("quantity must be positive")
    if not idempotency_key.strip():
        raise ValueError("idempotency_key is required")

    async with tenant_transaction(session, tenant_id, workspace_id):
        subscription = (
            await session.execute(
                text(
                    "SELECT id, plan_version_id, current_period_start, current_period_end "
                    "FROM subscriptions "
                    "WHERE tenant_id = :tenant_id "
                    "AND status IN ('trial', 'active', 'grace') "
                    "AND current_period_start <= now() AND current_period_end > now() "
                    "FOR UPDATE"
                ),
                {"tenant_id": tenant_id},
            )
        ).one_or_none()
        if subscription is None:
            raise EntitlementDeniedError("subscription_inactive")

        entitlement = (
            await session.execute(
                text(
                    "SELECT COALESCE(o.enabled_override, p.enabled) AS enabled, "
                    "COALESCE(o.limit_mode, p.limit_mode) AS limit_mode, "
                    "CASE WHEN o.limit_mode IS NULL THEN p.limit_value ELSE o.limit_value END "
                    "AS limit_value "
                    "FROM plan_entitlements p "
                    "LEFT JOIN entitlement_overrides o "
                    "ON o.tenant_id = :tenant_id "
                    "AND o.entitlement_key = p.entitlement_key "
                    "WHERE p.plan_version_id = :plan_version_id "
                    "AND p.entitlement_key = :entitlement_key"
                ),
                {
                    "tenant_id": tenant_id,
                    "plan_version_id": subscription.plan_version_id,
                    "entitlement_key": entitlement_key,
                },
            )
        ).one_or_none()
        if entitlement is None or not entitlement.enabled:
            raise EntitlementDeniedError("entitlement_disabled")

        existing = (
            await session.execute(
                text(
                    "SELECT id, workspace_id, quantity, status FROM quota_reservations "
                    "WHERE tenant_id = :tenant_id AND entitlement_key = :entitlement_key "
                    "AND idempotency_key = :idempotency_key"
                ),
                {
                    "tenant_id": tenant_id,
                    "entitlement_key": entitlement_key,
                    "idempotency_key": idempotency_key,
                },
            )
        ).one_or_none()
        if existing is not None and (
            existing.workspace_id != workspace_id or existing.quantity != quantity
        ):
            raise IdempotencyConflictError

        totals = (
            await session.execute(
                text(
                    "SELECT "
                    "COALESCE((SELECT SUM(quantity) FROM usage_events "
                    "WHERE tenant_id = :tenant_id AND entitlement_key = :entitlement_key "
                    "AND occurred_at >= :period_start AND occurred_at < :period_end), 0) "
                    "AS consumed, "
                    "COALESCE((SELECT SUM(quantity) FROM quota_reservations "
                    "WHERE tenant_id = :tenant_id AND entitlement_key = :entitlement_key "
                    "AND period_start = :period_start AND period_end = :period_end "
                    "AND status = 'active' AND expires_at > now()), 0) AS reserved"
                ),
                {
                    "tenant_id": tenant_id,
                    "entitlement_key": entitlement_key,
                    "period_start": subscription.current_period_start,
                    "period_end": subscription.current_period_end,
                },
            )
        ).one()

        limit = entitlement.limit_value if entitlement.limit_mode == "finite" else None
        if existing is not None:
            return _decision(
                existing.id,
                entitlement_key,
                quantity,
                limit,
                totals.consumed,
                totals.reserved,
                replay=True,
            )
        if limit is not None and totals.consumed + totals.reserved + quantity > limit:
            raise EntitlementDeniedError("quota_exceeded")

        reservation_id = uuid4()
        now = datetime.now(UTC)
        expires_at = min(now + ttl, subscription.current_period_end)
        await session.execute(
            text(
                "INSERT INTO quota_reservations "
                "(id, tenant_id, workspace_id, entitlement_key, quantity, idempotency_key, "
                "status, period_start, period_end, expires_at) "
                "VALUES (:id, :tenant_id, :workspace_id, :entitlement_key, :quantity, "
                ":idempotency_key, 'active', :period_start, :period_end, :expires_at)"
            ),
            {
                "id": reservation_id,
                "tenant_id": tenant_id,
                "workspace_id": workspace_id,
                "entitlement_key": entitlement_key,
                "quantity": quantity,
                "idempotency_key": idempotency_key,
                "period_start": subscription.current_period_start,
                "period_end": subscription.current_period_end,
                "expires_at": expires_at,
            },
        )
        return _decision(
            reservation_id,
            entitlement_key,
            quantity,
            limit,
            totals.consumed,
            totals.reserved + quantity,
        )


async def commit_reservation(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID, reservation_id: UUID
) -> UUID:
    async with tenant_transaction(session, tenant_id, workspace_id):
        reservation = (
            await session.execute(
                text(
                    "SELECT id, entitlement_key, quantity, status, expires_at "
                    "FROM quota_reservations WHERE id = :id AND tenant_id = :tenant_id "
                    "AND workspace_id = :workspace_id FOR UPDATE"
                ),
                {"id": reservation_id, "tenant_id": tenant_id, "workspace_id": workspace_id},
            )
        ).one_or_none()
        if reservation is None:
            raise EntitlementDeniedError("reservation_unavailable")

        usage_key = f"reservation:{reservation_id}"
        existing_event = (
            await session.execute(
                text(
                    "SELECT id FROM usage_events WHERE tenant_id = :tenant_id "
                    "AND entitlement_key = :entitlement_key AND idempotency_key = :key"
                ),
                {
                    "tenant_id": tenant_id,
                    "entitlement_key": reservation.entitlement_key,
                    "key": usage_key,
                },
            )
        ).scalar_one_or_none()
        if reservation.status == "committed" and existing_event is not None:
            return existing_event
        if reservation.status != "active" or reservation.expires_at <= datetime.now(UTC):
            raise EntitlementDeniedError("reservation_unavailable")

        event_id = uuid4()
        await session.execute(
            text(
                "INSERT INTO usage_events "
                "(id, tenant_id, workspace_id, entitlement_key, quantity, "
                "idempotency_key, occurred_at) "
                "VALUES (:id, :tenant_id, :workspace_id, :entitlement_key, "
                ":quantity, :key, now())"
            ),
            {
                "id": event_id,
                "tenant_id": tenant_id,
                "workspace_id": workspace_id,
                "entitlement_key": reservation.entitlement_key,
                "quantity": reservation.quantity,
                "key": usage_key,
            },
        )
        await session.execute(
            text("UPDATE quota_reservations SET status = 'committed' WHERE id = :id"),
            {"id": reservation_id},
        )
        return event_id


def _decision(
    reservation_id: UUID,
    entitlement_key: str,
    quantity: int,
    limit: int | None,
    consumed: int,
    reserved: int,
    *,
    replay: bool = False,
) -> QuotaReservationDecision:
    remaining = None if limit is None else max(0, limit - consumed - reserved)
    return QuotaReservationDecision(
        reservation_id=reservation_id,
        entitlement_key=entitlement_key,
        quantity=quantity,
        limit=limit,
        consumed=consumed,
        reserved=reserved,
        remaining=remaining,
        idempotent_replay=replay,
    )
