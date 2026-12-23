# ruff: noqa: E501, S105, S106
"""Unit tests for the email domain (no network, no database)."""

import hashlib
import hmac
import re
import smtplib
from pathlib import Path
from uuid import uuid4

import pytest
from pydantic import ValidationError

from app.core.authorization import ROLE_PERMISSIONS, Permission
from app.core.config import Settings
from app.core.ratelimit import route_class
from app.email import schemas
from app.email.compose import Sender, build_message
from app.email.errors import EmailError
from app.email.leads import score_lead
from app.email.public import HmacSha256Verifier
from app.email.security import email_keys, ip_prefix, mask_email, normalize_email, seal_aad
from app.email.service import parse_csv, view_email
from app.email.transport import FakeTransport, SmtpConfig, SmtpTransport, TransportError
from app.models import MembershipRole

SETTINGS = Settings(email_secret_key="s" * 40)
SENDER = Sender("Acme", "news@acme.example.test", None, "1 Main St, Springfield")


def test_email_normalization_and_masking() -> None:
    assert normalize_email("  Jane.Doe@Example.COM ") == "jane.doe@example.com"
    for bad in ("a@b", "no-at", "a b@example.com", "a@example.com\r\nBcc: x@y.z", "<a@b.co>", ""):
        assert normalize_email(bad) is None
    assert mask_email("jane@example.com") == "j***@example.com"
    assert view_email("jane@example.com", MembershipRole.VIEWER) == "j***@example.com"
    assert view_email("jane@example.com", MembershipRole.OPERATOR) == "jane@example.com"


def test_ip_prefix_never_keeps_full_address() -> None:
    assert ip_prefix("203.0.113.77") == "203.0.113.0/24"
    assert ip_prefix("2001:db8:1:2::9") == "2001:db8:1::/48"
    assert ip_prefix("garbage") is None and ip_prefix(None) is None


def test_keys_fail_closed_and_hash_is_tenant_keyed() -> None:
    with pytest.raises(EmailError) as unset:
        email_keys(Settings())
    assert unset.value.code == "email_not_configured"
    with pytest.raises(EmailError):
        email_keys(Settings(email_secret_key="short"))
    keys = email_keys(SETTINGS)
    a, b = uuid4(), uuid4()
    assert keys.email_hash(a, "x@example.com") != keys.email_hash(b, "x@example.com")
    assert keys.email_hash(a, "x@example.com") == keys.email_hash(a, "x@example.com")
    assert "x@example.com" not in keys.email_hash(a, "x@example.com")


def test_signed_expiring_tokens() -> None:
    keys = email_keys(SETTINGS)
    token = keys.mint_token("confirm", 60, now=1000)
    assert keys.verify_token(token, "confirm", now=1030)
    assert not keys.verify_token(token, "confirm", now=1061)  # expired
    assert not keys.verify_token(token, "unsubscribe", now=1030)  # wrong purpose
    assert not keys.verify_token(
        token[:-1] + ("0" if token[-1] != "0" else "1"), "confirm", now=1030
    )
    assert not keys.verify_token("v1.c.9999999999.nonce", "confirm")
    assert not keys.verify_token("x" * 500, "confirm")
    other = email_keys(Settings(email_secret_key="o" * 40))
    assert not other.verify_token(token, "confirm", now=1030)


def test_seal_binds_tenant_workspace_and_purpose() -> None:
    keys = email_keys(SETTINGS)
    t, w = uuid4(), uuid4()
    sealed = keys.seal("smtp-password", seal_aad(t, w, "smtp_password"))
    assert "smtp-password" not in sealed
    assert keys.unseal(sealed, seal_aad(t, w, "smtp_password")) == "smtp-password"
    for aad in (seal_aad(uuid4(), w, "smtp_password"), seal_aad(t, w, "webhook_secret")):
        with pytest.raises(EmailError):
            keys.unseal(sealed, aad)


def test_message_has_one_click_headers_footer_and_no_header_injection() -> None:
    message = build_message(
        sender=SENDER,
        to_email="reader@example.test",
        subject="Hello\r\nBcc: evil@example.test",
        preheader="<b>pre</b>",
        body_text="Line <script>alert(1)</script>\n\nhttps://example.test/post",
        unsubscribe_url="https://app.test/api/v1/public/unsubscribe?token=abc",
        unsubscribe_mailto="mailto:news@acme.example.test?subject=unsubscribe",
    )
    assert "\n" not in message["Subject"] and message["Bcc"] is None
    assert message["List-Unsubscribe-Post"] == "List-Unsubscribe=One-Click"
    assert message["List-Unsubscribe"].startswith(
        "<https://app.test/api/v1/public/unsubscribe?token=abc>"
    )
    plain = message.get_body(("plain",)).get_content()
    assert "1 Main St, Springfield" in plain and "Unsubscribe: https://app.test" in plain
    html = message.get_body(("html",)).get_content()
    assert "<script>" not in html and "&lt;script&gt;" in html and "&lt;b&gt;pre" in html
    assert 'href="https://example.test/post"' in html


def test_transactional_message_has_no_unsubscribe_headers() -> None:
    message = build_message(
        sender=SENDER, to_email="a@example.test", subject="Confirm", preheader=None,
        body_text="x", unsubscribe_url=None,
    )  # fmt: skip
    assert message["List-Unsubscribe"] is None


class _FakeSmtp:
    calls: list[str] = []
    fail: Exception | None = None

    def __init__(self, host, port, timeout=None, context=None) -> None:
        if _FakeSmtp.fail:
            raise _FakeSmtp.fail
        self.calls = _FakeSmtp.calls

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def starttls(self, context=None):
        self.calls.append("starttls")

    def login(self, user, password):
        self.calls.append(f"login:{user}")

    def send_message(self, message):
        self.calls.append("send")
        return {}


async def test_smtp_transport_uses_starttls_and_maps_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(smtplib, "SMTP", _FakeSmtp)
    monkeypatch.setattr(
        "app.email.transport.socket.getaddrinfo",
        lambda *a, **k: [(2, 1, 6, "", ("93.184.216.34", 587))],
    )
    _FakeSmtp.calls, _FakeSmtp.fail = [], None
    message = build_message(
        sender=SENDER, to_email="a@example.test", subject="s", preheader=None,
        body_text="b", unsubscribe_url=None,
    )  # fmt: skip
    transport = SmtpTransport(SmtpConfig("smtp.example.test", 587, "starttls", "user", "pw"))
    provider_id = await transport.send(message)
    assert _FakeSmtp.calls == ["starttls", "login:user", "send"]
    assert provider_id.endswith("@acme.example.test")
    _FakeSmtp.fail = OSError("down")
    with pytest.raises(TransportError) as transient:
        await transport.send(message)
    assert not transient.value.permanent and "down" not in transient.value.code
    _FakeSmtp.fail = smtplib.SMTPRecipientsRefused({"a@example.test": (550, b"no")})
    with pytest.raises(TransportError) as permanent:
        await transport.send(message)
    assert permanent.value.permanent


async def test_fake_transport_records_and_fails_per_recipient() -> None:
    fake = FakeTransport(failures={"bad@example.test": TransportError("smtp_550", permanent=True)})
    ok = build_message(
        sender=SENDER, to_email="ok@example.test", subject="s", preheader=None,
        body_text="b", unsubscribe_url=None,
    )  # fmt: skip
    bad = build_message(
        sender=SENDER, to_email="bad@example.test", subject="s", preheader=None,
        body_text="b", unsubscribe_url=None,
    )  # fmt: skip
    assert await fake.send(ok)
    with pytest.raises(TransportError):
        await fake.send(bad)
    assert len(fake.sent) == 1


def test_csv_parsing_limits_and_columns() -> None:
    rows = parse_csv("﻿Email,Name\na@example.test,A\nb@example.test,\n", 10)
    assert rows == [("a@example.test", "A"), ("b@example.test", None)]
    with pytest.raises(EmailError) as no_email:
        parse_csv("name\nx\n", 10)
    assert no_email.value.code == "csv_email_column_required"
    with pytest.raises(EmailError) as too_many:
        parse_csv("email\na@example.test\nb@example.test\n", 1)
    assert too_many.value.status_code == 413


def test_lead_score_is_explained() -> None:
    score, rules = score_lead(
        consent_method="double_opt_in", source="signup_form", has_product=True
    )
    assert score == sum(r["points"] for r in rules) == 90
    assert score_lead(consent_method=None, source="manual", has_product=False) == (0, [])


def test_import_requires_substantive_attestation_and_schemas_forbid_extras() -> None:
    with pytest.raises(ValidationError):
        schemas.ImportCreate(
            list_id=uuid4(), csv_text="email\na@b.co", attested=True, attestation_text="yes"
        )
    with pytest.raises(ValidationError):
        schemas.SubscribeRequest(email="a@example.test", consent_text_version="v1", tenant_id="x")
    with pytest.raises(ValidationError):
        schemas.FormCreate(
            name="f", list_id=uuid4(), consent_texts={"v1": "  "}, current_consent_version="v1"
        )


def _sign(secret: str, body: bytes, ts: str) -> str:
    message = ts.encode() + b"." + body
    return "sha256=" + hmac.new(secret.encode(), message, hashlib.sha256).hexdigest()


def test_webhook_signature_verifier() -> None:
    body = b'{"events": []}'
    now = 1_800_000_000.0
    ts = str(int(now))
    good = _sign("secret", body, ts)
    verifier = HmacSha256Verifier()
    assert verifier.verify("secret", body, good, ts, now)
    assert not verifier.verify("other", body, good, ts, now)
    assert not verifier.verify("secret", body + b" ", good, ts, now)
    assert not verifier.verify("secret", body, None, ts, now)
    assert not verifier.verify("secret", body, good.replace("sha256=", ""), ts, now)
    # Timestamp is part of the signed material and must be present and fresh (+-5 minutes).
    assert not verifier.verify("secret", body, good, None, now)
    assert not verifier.verify("secret", body, good, str(int(now) + 1), now)
    assert not verifier.verify("secret", body, good, "abc", now)
    old = str(int(now) - 301)
    assert not verifier.verify("secret", body, _sign("secret", body, old), old, now)
    future = str(int(now) + 301)
    assert not verifier.verify("secret", body, _sign("secret", body, future), future, now)
    edge = str(int(now) - 299)
    assert verifier.verify("secret", body, _sign("secret", body, edge), edge, now)
    # The old body-only signature no longer verifies.
    legacy = "sha256=" + hmac.new(b"secret", body, hashlib.sha256).hexdigest()
    assert not verifier.verify("secret", body, legacy, ts, now)


def test_permissions_and_public_rate_class() -> None:
    assert Permission.EMAIL_MANAGE in ROLE_PERMISSIONS[MembershipRole.OWNER]
    assert Permission.EMAIL_MANAGE in ROLE_PERMISSIONS[MembershipRole.ADMIN]
    assert Permission.EMAIL_MANAGE not in ROLE_PERMISSIONS[MembershipRole.OPERATOR]
    assert Permission.EMAIL_MANAGE not in ROLE_PERMISSIONS[MembershipRole.VIEWER]
    assert route_class("POST", "/api/v1/public/forms/x/subscribe") == "public"
    assert route_class("GET", "/api/v1/tenants") == "read"


def test_migration_enables_forced_rls_and_append_only_grants() -> None:
    source = (Path(__file__).parents[1] / "alembic/versions/20261226_0016_email.py").read_text()
    assert 'revision: str = "20261226_0016"' in source and '"20261226_0017"' in source
    tables = re.search(r"TABLES = \((.*?)\)", source, re.S).group(1)
    assert len(re.findall(r'"(\w+)"', tables)) == 13
    assert "FORCE ROW LEVEL SECURITY" in source and "aura_runtime" in source
    grants = re.search(r"GRANTS = \{(.*?)\}", source, re.S).group(1)
    assert '"consents": "SELECT, INSERT"' in grants and '"suppressions": "SELECT, INSERT"' in grants
    assert source.count("STABLE SECURITY DEFINER") == 3


@pytest.mark.parametrize(
    "resolved", ["127.0.0.1", "10.0.0.5", "169.254.169.254", "::ffff:127.0.0.1", "::1"]
)
async def test_smtp_transport_blocks_hosts_resolving_to_internal_addresses(
    monkeypatch: pytest.MonkeyPatch, resolved: str
) -> None:
    """A hostname (or 2130706433-style spelling) that resolves internally is never dialled."""
    monkeypatch.setattr(smtplib, "SMTP", _FakeSmtp)
    monkeypatch.setattr(
        "app.email.transport.socket.getaddrinfo",
        lambda *a, **k: [(2, 1, 6, "", (resolved, 25))],
    )
    _FakeSmtp.calls, _FakeSmtp.fail = [], None
    message = build_message(
        sender=SENDER, to_email="a@example.test", subject="s", preheader=None,
        body_text="b", unsubscribe_url=None,
    )  # fmt: skip
    transport = SmtpTransport(SmtpConfig("internal.example.test", 25, "none", None, None))
    with pytest.raises(TransportError) as denied:
        await transport.send(message)
    assert denied.value.code == "smtp_host_not_allowed" and denied.value.permanent
    assert _FakeSmtp.calls == []


async def test_public_email_routes_are_throttled_per_client_ip(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The global limiter exempts /api/v1/public/, so confirm/unsubscribe/webhook self-limit."""
    from types import SimpleNamespace

    from app.api.routes import email_public
    from app.core.ratelimit import RateDecision
    from app.email import public as public_module

    subjects: list[str] = []

    async def deny(cache, settings, subject, klass, method):
        subjects.append(subject)
        return RateDecision(allowed=False, retry_after_seconds=5)

    monkeypatch.setattr(public_module, "consume", deny)
    settings = SimpleNamespace(rate_limit_enabled=True, rate_limit_trust_forwarded_for=False)
    monkeypatch.setattr(email_public, "get_settings", lambda: settings)
    monkeypatch.setattr(public_module, "get_cache", lambda: None)
    request = SimpleNamespace(scope={"headers": [], "client": ("203.0.113.9", 1234)})
    with pytest.raises(EmailError) as denied:
        await email_public.ip_throttle(request)  # type: ignore[arg-type]
    assert denied.value.status_code == 429
    assert subjects and "203.0.113.9" not in subjects[0]
    assert email_public.router.dependencies
