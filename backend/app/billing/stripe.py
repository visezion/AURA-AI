"""Stripe adapter over the REST API (plain httpx, no vendor SDK).

Only Checkout (subscription mode), Customer Portal, customer creation and webhook verification
are implemented. The secret key is read from ``AURA_STRIPE_SECRET_KEY`` and is never logged.
"""

import hmac
import logging
from datetime import UTC, datetime
from typing import Any
from uuid import UUID

import httpx

from app.billing.provider import (
    BillingProviderError,
    ProviderEvent,
    hmac_sha256_hex,
    parse_uuid,
    require_https,
)
from app.core.config import Settings

logger = logging.getLogger("aura.billing.stripe")

HANDLED_EVENTS = frozenset(
    {
        "checkout.session.completed",
        "customer.subscription.created",
        "customer.subscription.updated",
        "customer.subscription.deleted",
        "invoice.paid",
        "invoice.payment_failed",
    }
)


def _int(value: object) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _str(value: object, limit: int = 120) -> str | None:
    return value[:limit] if isinstance(value, str) and value else None


def _first(items: object) -> dict[str, Any]:
    if isinstance(items, dict):
        data = items.get("data")
        if isinstance(data, list) and data and isinstance(data[0], dict):
            return data[0]
    return {}


def _metadata_tenant(obj: dict[str, Any]) -> UUID | None:
    for container in (obj.get("metadata"), (obj.get("subscription_details") or {}).get("metadata")):
        if isinstance(container, dict) and (tenant := parse_uuid(container.get("tenant_id"))):
            return tenant
    return parse_uuid(obj.get("client_reference_id"))


def extract_payload(event_type: str, obj: dict[str, Any]) -> dict[str, Any]:
    """Reduce a Stripe object to the identifiers and numbers the processor needs."""
    customer = _str(obj.get("customer"))
    if event_type == "checkout.session.completed":
        return {
            "customer": customer,
            "subscription": _str(obj.get("subscription")),
            "mode": _str(obj.get("mode"), 20),
        }
    if event_type.startswith("customer.subscription."):
        item = _first(obj.get("items"))
        price = item.get("price") if isinstance(item.get("price"), dict) else {}
        return {
            "subscription": _str(obj.get("id")),
            "customer": customer,
            "status": _str(obj.get("status"), 30),
            "price_id": _str(price.get("id")),
            "period_start": _int(obj.get("current_period_start"))
            or _int(item.get("current_period_start")),
            "period_end": _int(obj.get("current_period_end"))
            or _int(item.get("current_period_end")),
            "cancel_at_period_end": bool(obj.get("cancel_at_period_end")),
            "trial_end": _int(obj.get("trial_end")),
        }
    line_period = _first(obj.get("lines")).get("period")
    line_period = line_period if isinstance(line_period, dict) else {}
    return {
        "invoice": _str(obj.get("id")),
        "customer": customer,
        "subscription": _str(obj.get("subscription")),
        "status": _str(obj.get("status"), 30),
        "amount_due": _int(obj.get("amount_due")),
        "amount_paid": _int(obj.get("amount_paid")),
        "currency": _str(obj.get("currency"), 3),
        "hosted_invoice_url": _str(obj.get("hosted_invoice_url"), 1000),
        "created": _int(obj.get("created")),
        "period_start": _int(line_period.get("start")) or _int(obj.get("period_start")),
        "period_end": _int(line_period.get("end")) or _int(obj.get("period_end")),
    }


def _flatten(prefix: str, value: Any, out: dict[str, str]) -> None:
    if isinstance(value, dict):
        for key, item in value.items():
            _flatten(f"{prefix}[{key}]", item, out)
    elif isinstance(value, list):
        for index, item in enumerate(value):
            _flatten(f"{prefix}[{index}]", item, out)
    elif value is not None:
        out[prefix] = str(value).lower() if isinstance(value, bool) else str(value)


def form_encode(data: dict[str, Any]) -> dict[str, str]:
    out: dict[str, str] = {}
    for key, value in data.items():
        _flatten(key, value, out)
    return out


class StripeProvider:
    name = "stripe"

    def __init__(
        self, settings: Settings, *, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        self._settings = settings
        self._transport = transport

    # --- REST ----------------------------------------------------------------------------

    def _key(self) -> str:
        secret = self._settings.stripe_secret_key
        if secret is None or not secret.get_secret_value():
            raise BillingProviderError("billing_not_configured", 503)
        return secret.get_secret_value()

    async def _post(
        self, path: str, data: dict[str, Any], *, idempotency_key: str | None = None
    ) -> dict[str, Any]:
        headers = {"Authorization": f"Bearer {self._key()}"}
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key[:255]
        try:
            async with httpx.AsyncClient(
                base_url=self._settings.stripe_api_base,
                timeout=self._settings.billing_http_timeout_seconds,
                transport=self._transport,
            ) as client:
                response = await client.post(path, data=form_encode(data), headers=headers)
        except httpx.HTTPError as exc:
            logger.warning("stripe request failed", extra={"error_type": type(exc).__name__})
            raise BillingProviderError("provider_unavailable", 503) from exc
        if response.status_code >= 400:
            logger.warning("stripe rejected request", extra={"status": response.status_code})
            raise BillingProviderError("provider_rejected", 502)
        try:
            body = response.json()
        except ValueError as exc:
            raise BillingProviderError("provider_invalid_response") from exc
        if not isinstance(body, dict):
            raise BillingProviderError("provider_invalid_response")
        return body

    async def create_customer(
        self, *, tenant_id: UUID, name: str, email: str | None, idempotency_key: str
    ) -> str:
        data: dict[str, Any] = {"name": name, "metadata": {"tenant_id": str(tenant_id)}}
        if email:
            data["email"] = email
        body = await self._post("/v1/customers", data, idempotency_key=idempotency_key)
        customer = _str(body.get("id"))
        if customer is None:
            raise BillingProviderError("provider_invalid_response")
        return customer

    async def create_checkout_session(
        self,
        *,
        customer_id: str,
        price_id: str,
        tenant_id: UUID,
        success_url: str,
        cancel_url: str,
        idempotency_key: str,
    ) -> str:
        data = {
            "mode": "subscription",
            "customer": customer_id,
            "client_reference_id": str(tenant_id),
            "line_items": [{"price": price_id, "quantity": 1}],
            "success_url": success_url,
            "cancel_url": cancel_url,
            "metadata": {"tenant_id": str(tenant_id)},
            "subscription_data": {"metadata": {"tenant_id": str(tenant_id)}},
        }
        body = await self._post("/v1/checkout/sessions", data, idempotency_key=idempotency_key)
        return require_https(body.get("url"))

    async def create_portal_session(self, *, customer_id: str, return_url: str) -> str:
        body = await self._post(
            "/v1/billing_portal/sessions", {"customer": customer_id, "return_url": return_url}
        )
        return require_https(body.get("url"))

    # --- webhooks ------------------------------------------------------------------------

    def verify_webhook(
        self, raw_body: bytes, signature_header: str | None, *, now: datetime | None = None
    ) -> ProviderEvent:
        secret = self._settings.stripe_webhook_secret
        if secret is None or not secret.get_secret_value():
            raise BillingProviderError("billing_not_configured", 503)
        if not signature_header:
            raise BillingProviderError("invalid_signature", 400)
        timestamp: str | None = None
        candidates: list[str] = []
        for part in signature_header.split(","):
            key, _, value = part.strip().partition("=")
            if key == "t":
                timestamp = value
            elif key == "v1":
                candidates.append(value)
        if not timestamp or not timestamp.isdigit() or not candidates:
            raise BillingProviderError("invalid_signature", 400)
        expected = hmac_sha256_hex(secret.get_secret_value(), timestamp.encode() + b"." + raw_body)
        if not any(
            hmac.compare_digest(expected.encode(), candidate.encode()) for candidate in candidates
        ):
            raise BillingProviderError("invalid_signature", 400)
        current = (now or datetime.now(UTC)).timestamp()
        if abs(current - int(timestamp)) > self._settings.billing_webhook_tolerance_seconds:
            raise BillingProviderError("signature_expired", 400)
        return self._parse_event(raw_body)

    @staticmethod
    def _parse_event(raw_body: bytes) -> ProviderEvent:
        import json

        try:
            event = json.loads(raw_body)
            event_id, event_type = event["id"], event["type"]
            created = datetime.fromtimestamp(int(event["created"]), UTC)
            obj = event["data"]["object"]
        except (ValueError, KeyError, TypeError, OverflowError, OSError) as exc:
            raise BillingProviderError("invalid_event", 400) from exc
        if not (
            isinstance(event_id, str) and isinstance(event_type, str) and isinstance(obj, dict)
        ):
            raise BillingProviderError("invalid_event", 400)
        if event_type not in HANDLED_EVENTS:
            return ProviderEvent(event_id[:120], event_type[:120], created, {}, handled=False)
        payload = extract_payload(event_type, obj)
        return ProviderEvent(
            id=event_id[:120],
            type=event_type,
            created_at=created,
            payload=payload,
            tenant_hint=_metadata_tenant(obj),
            customer_id=payload.get("customer"),
        )
