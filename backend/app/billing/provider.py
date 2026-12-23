"""Provider-neutral billing port (ADR-021).

Adapters never store card data and never log credentials. Webhook verification runs over the raw
request body. ``ProviderEvent.payload`` is already reduced to the minimal identifiers needed to
process the event; the full provider payload is never persisted.
"""

import hashlib
import hmac
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Protocol
from uuid import UUID


class BillingProviderError(Exception):
    """Provider call or verification failure. ``code`` is safe to return to clients."""

    def __init__(self, code: str, status_code: int = 502) -> None:
        self.code = code
        self.status_code = status_code
        super().__init__(code)


@dataclass(frozen=True)
class ProviderEvent:
    id: str
    type: str
    created_at: datetime
    payload: dict[str, Any]
    tenant_hint: UUID | None = None
    customer_id: str | None = None
    handled: bool = True
    extra: dict[str, Any] = field(default_factory=dict)


class BillingProvider(Protocol):
    name: str

    async def create_customer(
        self, *, tenant_id: UUID, name: str, email: str | None, idempotency_key: str
    ) -> str: ...

    async def create_checkout_session(
        self,
        *,
        customer_id: str,
        price_id: str,
        tenant_id: UUID,
        success_url: str,
        cancel_url: str,
        idempotency_key: str,
    ) -> str: ...

    async def create_portal_session(self, *, customer_id: str, return_url: str) -> str: ...

    def verify_webhook(
        self, raw_body: bytes, signature_header: str | None, *, now: datetime | None = None
    ) -> ProviderEvent: ...


def hmac_sha256_hex(secret: str, message: bytes) -> str:
    return hmac.new(secret.encode(), message, hashlib.sha256).hexdigest()


def require_https(url: object) -> str:
    if not isinstance(url, str) or not url.startswith("https://") or len(url) > 2000:
        raise BillingProviderError("provider_invalid_response")
    return url


def parse_uuid(value: object) -> UUID | None:
    try:
        return UUID(str(value))
    except (ValueError, TypeError):
        return None
