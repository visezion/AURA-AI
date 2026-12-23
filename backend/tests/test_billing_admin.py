# ruff: noqa: S105, S106
import json
from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qs
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy.exc import DBAPIError

from app.admin.service import AdminContext, like_pattern, translate_database_error
from app.billing.paddle import PaddleProvider
from app.billing.processor import STATUS_MAP
from app.billing.provider import BillingProviderError, hmac_sha256_hex
from app.billing.stripe import StripeProvider, form_encode
from app.core.authorization import AuthorizationDeniedError
from app.core.config import DeploymentModel, Settings
from app.core.database import get_database_session
from app.core.lifecycle import LifecycleError
from app.main import app

SECRET = "whsec_test_secret"
TENANT = uuid4()
NOW = datetime(2026, 12, 26, 12, 0, tzinfo=UTC)


def settings(**overrides) -> Settings:
    values = {
        "billing_enabled": True,
        "deployment_model": DeploymentModel.CLOUD_SAAS,
        "stripe_secret_key": "sk_test_x",
        "stripe_webhook_secret": SECRET,
        "paddle_api_key": "pd_key",
        "paddle_webhook_secret": "pdl_secret",
    }
    return Settings(**{**values, **overrides})


def signed(body: bytes, *, at: datetime = NOW, secret: str = SECRET) -> str:
    ts = str(int(at.timestamp()))
    return f"t={ts},v1={hmac_sha256_hex(secret, ts.encode() + b'.' + body)}"


def stripe_event(event_type: str, obj: dict, event_id: str = "evt_1") -> bytes:
    return json.dumps(
        {
            "id": event_id,
            "type": event_type,
            "created": int(NOW.timestamp()),
            "data": {"object": obj},
        }
    ).encode()


def test_billing_active_only_for_cloud_saas() -> None:
    assert settings().billing_active
    assert not settings(deployment_model=DeploymentModel.SELF_HOSTED).billing_active
    assert not settings(billing_enabled=False).billing_active


def test_stripe_verifies_signature_and_extracts_minimal_subscription_payload() -> None:
    body = stripe_event(
        "customer.subscription.updated",
        {
            "id": "sub_1",
            "customer": "cus_1",
            "status": "past_due",
            "cancel_at_period_end": True,
            "metadata": {"tenant_id": str(TENANT)},
            "items": {"data": [{"price": {"id": "price_1"}, "current_period_end": 1790000000}]},
            "default_payment_method": {"card": {"last4": "4242"}},
        },
    )
    event = StripeProvider(settings()).verify_webhook(body, signed(body), now=NOW)
    assert event.tenant_hint == TENANT
    assert event.customer_id == "cus_1"
    assert event.payload["status"] == "past_due"
    assert event.payload["price_id"] == "price_1"
    assert event.payload["period_end"] == 1790000000
    assert "4242" not in json.dumps(event.payload)


def test_stripe_rejects_bad_tampered_missing_and_expired_signatures() -> None:
    provider = StripeProvider(settings())
    body = stripe_event("invoice.paid", {"id": "in_1", "customer": "cus_1"})
    for header, now in (
        (None, NOW),
        ("garbage", NOW),
        (signed(body, secret="other"), NOW),
        (signed(body), NOW + timedelta(seconds=301)),
    ):
        with pytest.raises(BillingProviderError):
            provider.verify_webhook(body, header, now=now)
    with pytest.raises(BillingProviderError):
        provider.verify_webhook(body + b" ", signed(body), now=NOW)
    # inside tolerance and with a rotated secret candidate present
    ts = str(int(NOW.timestamp()))
    good = hmac_sha256_hex(SECRET, ts.encode() + b"." + body)
    header = f"t={ts},v1={'0' * 64},v1={good}"
    assert (
        provider.verify_webhook(body, header, now=NOW + timedelta(seconds=299)).type
        == "invoice.paid"
    )


def test_stripe_unconfigured_secret_fails_closed() -> None:
    provider = StripeProvider(settings(stripe_webhook_secret=None))
    with pytest.raises(BillingProviderError) as error:
        provider.verify_webhook(b"{}", "t=1,v1=a", now=NOW)
    assert error.value.code == "billing_not_configured"


def test_stripe_unhandled_event_is_reported_unhandled() -> None:
    body = stripe_event("charge.refunded", {"id": "ch_1"})
    event = StripeProvider(settings()).verify_webhook(body, signed(body), now=NOW)
    assert event.handled is False


def test_form_encoding_matches_stripe_nested_syntax() -> None:
    encoded = form_encode({"line_items": [{"price": "p", "quantity": 1}], "metadata": {"a": "b"}})
    assert encoded == {
        "line_items[0][price]": "p",
        "line_items[0][quantity]": "1",
        "metadata[a]": "b",
    }


@pytest.mark.asyncio
async def test_stripe_checkout_and_portal_requests() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        if request.url.path == "/v1/customers":
            return httpx.Response(200, json={"id": "cus_9"})
        return httpx.Response(200, json={"url": "https://checkout.stripe.test/c/abc"})

    provider = StripeProvider(settings(), transport=httpx.MockTransport(handler))
    customer = await provider.create_customer(
        tenant_id=TENANT, name="Acme", email=None, idempotency_key="k-1"
    )
    url = await provider.create_checkout_session(
        customer_id=customer,
        price_id="price_1",
        tenant_id=TENANT,
        success_url="https://app.test/b?ok",
        cancel_url="https://app.test/b?no",
        idempotency_key="k-2",
    )
    portal = await provider.create_portal_session(
        customer_id=customer, return_url="https://app.test/b"
    )
    assert url.startswith("https://") and portal.startswith("https://")
    checkout = seen[1]
    form = parse_qs(checkout.content.decode())
    assert form["mode"] == ["subscription"]
    assert form["client_reference_id"] == [str(TENANT)]
    assert form["subscription_data[metadata][tenant_id]"] == [str(TENANT)]
    assert checkout.headers["Idempotency-Key"] == "k-2"
    assert checkout.headers["Authorization"] == "Bearer sk_test_x"
    assert seen[2].url.path == "/v1/billing_portal/sessions"


@pytest.mark.asyncio
async def test_provider_errors_never_leak_response_bodies_or_keys() -> None:
    def rejected(_: httpx.Request) -> httpx.Response:
        return httpx.Response(402, json={"error": {"message": "sk_test_x leaked"}})

    provider = StripeProvider(settings(), transport=httpx.MockTransport(rejected))
    with pytest.raises(BillingProviderError) as error:
        await provider.create_portal_session(customer_id="cus_1", return_url="https://a.test")
    assert error.value.code == "provider_rejected"
    assert "sk_test_x" not in str(error.value)

    def insecure(_: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"url": "http://evil.test"})

    provider = StripeProvider(settings(), transport=httpx.MockTransport(insecure))
    with pytest.raises(BillingProviderError):
        await provider.create_portal_session(customer_id="cus_1", return_url="https://a.test")


def test_paddle_signature_verification_unverified_skeleton() -> None:
    provider = PaddleProvider(settings())
    body = json.dumps(
        {
            "event_id": "evt_p1",
            "event_type": "subscription.updated",
            "occurred_at": "2026-12-26T12:00:00Z",
            "data": {"custom_data": {"tenant_id": str(TENANT)}},
        }
    ).encode()
    ts = str(int(NOW.timestamp()))
    header = f"ts={ts};h1={hmac_sha256_hex('pdl_secret', ts.encode() + b':' + body)}"
    event = provider.verify_webhook(body, header, now=NOW)
    assert event.tenant_hint == TENANT and event.handled is False
    for bad in (None, "ts=1;h1=zz", header.replace("h1=", "h1=0")):
        with pytest.raises(BillingProviderError):
            provider.verify_webhook(body, bad, now=NOW)
    with pytest.raises(BillingProviderError):
        provider.verify_webhook(body, header, now=NOW + timedelta(seconds=400))


def test_provider_status_mapping_covers_grace_and_suspension() -> None:
    assert STATUS_MAP["past_due"] == "grace"
    assert STATUS_MAP["unpaid"] == "suspended"
    assert STATUS_MAP["trialing"] == "trial"
    assert "canceled" not in STATUS_MAP  # handled as a downgrade, not a status


def test_like_pattern_escapes_wildcards() -> None:
    assert like_pattern(None) is None and like_pattern("  ") is None
    assert like_pattern("a%b_c") == "%a\\%b\\_c%"


def test_admin_context_role_hierarchy() -> None:
    reader = AdminContext(uuid4(), "readonly")
    assert reader.allows("readonly") and not reader.allows("support")
    assert AdminContext(uuid4(), "super_admin").allows("support")
    assert not AdminContext(uuid4(), "bogus").allows("readonly")


def test_database_errors_map_to_http_semantics() -> None:
    class Orig(Exception):
        pass

    def wrap(message: str) -> DBAPIError:
        return DBAPIError("stmt", {}, Orig(message))

    assert isinstance(
        translate_database_error(wrap("platform_admin_required")), AuthorizationDeniedError
    )
    mapped = translate_database_error(wrap("plan_not_found"))
    assert isinstance(mapped, LifecycleError) and mapped.status_code == 404


# --- HTTP surface with billing/admin disabled (default configuration) ------------------------


def test_webhook_and_billing_routes_404_when_billing_disabled() -> None:
    app.dependency_overrides[get_database_session] = lambda: None  # no database is touched
    client = TestClient(app)
    response = client.post("/api/v1/billing/webhooks/stripe", content=b"{}")
    assert response.status_code == 404
    app.dependency_overrides.clear()
    assert "billing_disabled" in response.text


def test_admin_routes_require_authentication_and_are_not_open() -> None:
    client = TestClient(app)
    for path in ("/api/v1/admin/tenants", "/api/v1/admin/system/health", "/api/v1/admin/audit"):
        assert client.get(path).status_code in (401, 403, 404)


def test_public_announcements_route_is_registered() -> None:
    paths = set(app.openapi()["paths"])
    assert "/api/v1/announcements/active" in paths
    assert "/api/v1/plans" in paths


def test_stripe_non_ascii_signature_candidate_is_rejected_not_a_server_error() -> None:
    provider = StripeProvider(settings())
    body = stripe_event("invoice.paid", {"id": "in_1", "customer": "cus_1"})
    ts = str(int(NOW.timestamp()))
    with pytest.raises(BillingProviderError) as bad:
        provider.verify_webhook(body, f"t={ts},v1=éé", now=NOW)
    assert bad.value.status_code == 400
