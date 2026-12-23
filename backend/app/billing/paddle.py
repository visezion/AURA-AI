"""Paddle Billing adapter skeleton. UNVERIFIED: never exercised against the Paddle sandbox.

Webhook signature verification (``Paddle-Signature: ts=...;h1=...`` over ``ts:body``) and the
minimal API calls exist so the port is proven provider-neutral; event-to-subscription mapping is
not implemented, so verified events are reported as unhandled and recorded as ignored.
Do not enable in production before a sandbox run and legal/tax review (BILLING.md).
"""

import hmac
import json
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

logger = logging.getLogger("aura.billing.paddle")


class PaddleProvider:
    name = "paddle"

    def __init__(
        self, settings: Settings, *, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        self._settings = settings
        self._transport = transport

    async def _request(self, method: str, path: str, body: dict[str, Any]) -> dict[str, Any]:
        key = self._settings.paddle_api_key
        if key is None or not key.get_secret_value():
            raise BillingProviderError("billing_not_configured", 503)
        try:
            async with httpx.AsyncClient(
                base_url=self._settings.paddle_api_base,
                timeout=self._settings.billing_http_timeout_seconds,
                transport=self._transport,
            ) as client:
                response = await client.request(
                    method,
                    path,
                    json=body,
                    headers={"Authorization": f"Bearer {key.get_secret_value()}"},
                )
        except httpx.HTTPError as exc:
            logger.warning("paddle request failed", extra={"error_type": type(exc).__name__})
            raise BillingProviderError("provider_unavailable", 503) from exc
        if response.status_code >= 400:
            raise BillingProviderError("provider_rejected", 502)
        try:
            data = response.json().get("data")
        except ValueError as exc:
            raise BillingProviderError("provider_invalid_response") from exc
        if not isinstance(data, dict):
            raise BillingProviderError("provider_invalid_response")
        return data

    async def create_customer(
        self, *, tenant_id: UUID, name: str, email: str | None, idempotency_key: str
    ) -> str:
        if not email:
            raise BillingProviderError("billing_email_required", 422)
        data = await self._request(
            "POST",
            "/customers",
            {"name": name, "email": email, "custom_data": {"tenant_id": str(tenant_id)}},
        )
        customer = data.get("id")
        if not isinstance(customer, str):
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
        data = await self._request(
            "POST",
            "/transactions",
            {
                "items": [{"price_id": price_id, "quantity": 1}],
                "customer_id": customer_id,
                "custom_data": {"tenant_id": str(tenant_id)},
                "checkout": {"url": success_url},
            },
        )
        checkout = data.get("checkout")
        return require_https(checkout.get("url") if isinstance(checkout, dict) else None)

    async def create_portal_session(self, *, customer_id: str, return_url: str) -> str:
        data = await self._request("POST", f"/customers/{customer_id}/portal-sessions", {})
        urls = data.get("urls")
        general = urls.get("general") if isinstance(urls, dict) else None
        return require_https(general.get("overview") if isinstance(general, dict) else None)

    def verify_webhook(
        self, raw_body: bytes, signature_header: str | None, *, now: datetime | None = None
    ) -> ProviderEvent:
        secret = self._settings.paddle_webhook_secret
        if secret is None or not secret.get_secret_value():
            raise BillingProviderError("billing_not_configured", 503)
        if not signature_header:
            raise BillingProviderError("invalid_signature", 400)
        fields = dict(
            part.strip().partition("=")[::2] for part in signature_header.split(";") if "=" in part
        )
        timestamp, signature = fields.get("ts", ""), fields.get("h1", "")
        if not timestamp.isdigit() or not signature:
            raise BillingProviderError("invalid_signature", 400)
        expected = hmac_sha256_hex(secret.get_secret_value(), timestamp.encode() + b":" + raw_body)
        if not hmac.compare_digest(expected, signature):
            raise BillingProviderError("invalid_signature", 400)
        current = (now or datetime.now(UTC)).timestamp()
        if abs(current - int(timestamp)) > self._settings.billing_webhook_tolerance_seconds:
            raise BillingProviderError("signature_expired", 400)
        try:
            event = json.loads(raw_body)
            event_id, event_type = event["event_id"], event["event_type"]
            created = datetime.fromisoformat(event["occurred_at"].replace("Z", "+00:00"))
            custom = (event.get("data") or {}).get("custom_data") or {}
        except (ValueError, KeyError, TypeError, AttributeError) as exc:
            raise BillingProviderError("invalid_event", 400) from exc
        return ProviderEvent(
            id=str(event_id)[:120],
            type=str(event_type)[:120],
            created_at=created,
            payload={},
            tenant_hint=parse_uuid(custom.get("tenant_id")) if isinstance(custom, dict) else None,
            handled=False,
        )
