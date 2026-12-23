"""Unit tests for the beta waitlist and feedback pieces that need no database."""

import pytest
from pydantic import ValidationError

from app.api.routes.beta import BetaRequestIn, public_router
from app.api.routes.feedback import FeedbackCreate
from app.beta import service
from app.core.config import Settings
from app.core.ratelimit import limit_for
from app.feedback.service import TRANSITIONS


def settings(**overrides) -> Settings:
    return Settings(**{"public_base_url": "https://app.example.test", **overrides})


def application(**overrides) -> dict:
    return {
        "name": "Ada",
        "email": "ada@example.com",
        "company": "Example",
        "website": "example.com",
        "interest": "Marketing",
        "consent": True,
        "consent_text_version": service.CURRENT_CONSENT_VERSION,
        **overrides,
    }


def test_website_is_normalised_and_validated() -> None:
    assert BetaRequestIn(**application()).website == "https://example.com"
    assert BetaRequestIn(**application(website="http://example.com/x")).website.startswith(
        "http://"
    )
    for bad in ("ftp://example.com", "localhost", "javascript:alert(1)"):
        with pytest.raises(ValidationError):
            BetaRequestIn(**application(website=bad))
    with pytest.raises(ValidationError):
        BetaRequestIn(**application(unknown="x"))


def test_consent_text_is_versioned_and_hashable() -> None:
    view = service.consent_view()
    assert view["version"] == service.CURRENT_CONSENT_VERSION
    assert view["text"] == service.CONSENT_TEXTS[view["version"]]


def test_allowed_origins_include_console_and_public_base() -> None:
    allowed = service.allowed_origins(settings(cors_origins=["https://console.example.test/"]))
    assert allowed == {"https://console.example.test", "https://app.example.test"}


def test_sender_is_off_unless_host_and_from_are_set() -> None:
    assert service.sender_configured(settings()) is False
    assert service.sender_configured(settings(platform_mail_host="smtp.example.test")) is False
    both = settings(platform_mail_host="smtp.example.test", platform_mail_from="beta@example.test")
    assert service.sender_configured(both) is True


def test_confirmation_message_has_confirm_and_erase_links_but_no_stored_hashes() -> None:
    from uuid import uuid4

    mail = service.PendingMail(uuid4(), "ada@example.com", "Ada", "confirm-token", "erase-token")
    cfg = settings(platform_mail_host="smtp.example.test", platform_mail_from="beta@example.test")
    message = service.build_confirmation(cfg, mail)
    body = message.get_content()
    assert "https://app.example.test/api/v1/public/beta/confirm?token=confirm-token" in body
    assert "https://app.example.test/api/v1/public/beta/erase?token=erase-token" in body
    assert message["To"] == "ada@example.com" and message["From"] == "beta@example.test"
    assert service.token_hash("confirm-token") != "confirm-token"


def test_beta_rate_class_is_stricter_than_the_generic_public_class() -> None:
    cfg = settings()
    assert limit_for(cfg, "beta") == cfg.beta_rate_ip_per_minute < limit_for(cfg, "public")


def test_public_routes_never_require_identity() -> None:
    paths = {route.path for route in public_router.routes}  # type: ignore[attr-defined]
    assert {"/public/beta", "/public/beta/consent", "/public/beta/confirm"} <= paths
    assert all(route.path.startswith("/public/beta") for route in public_router.routes)  # type: ignore[attr-defined]


def test_feedback_input_rules() -> None:
    ok = FeedbackCreate(type="bug", message=" broken ", page_url="/calendar", severity="high")
    assert ok.message == "broken"
    assert FeedbackCreate(type="feedback", message="x", page_url="").page_url is None
    for bad in (
        {"type": "rant", "message": "x"},
        {"type": "bug", "message": ""},
        {"type": "bug", "message": "x", "page_url": "javascript:alert(1)"},
        {"type": "bug", "message": "x", "severity": "meh"},
        {"type": "bug", "message": "x" * 4001},
    ):
        with pytest.raises(ValidationError):
            FeedbackCreate(**bad)


def test_feedback_status_workflow_is_new_triaged_resolved() -> None:
    assert TRANSITIONS["new"] == {"triaged", "resolved"}
    assert TRANSITIONS["triaged"] == {"resolved"}
    assert "new" not in TRANSITIONS["resolved"]
