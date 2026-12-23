# ruff: noqa: E501, S105, S106
"""Live-PostgreSQL tests for consent-based email, with cross-tenant denial for every table/route.

Skipped unless AURA_TEST_ADMIN_DATABASE_URL and AURA_TEST_APP_DATABASE_URL are set (CI sets them).
"""

import asyncio
import hashlib
import hmac
import json
import os
import re
import sys
import time
from collections.abc import AsyncIterator
from dataclasses import dataclass
from pathlib import Path
from uuid import UUID, uuid4

import pytest
import pytest_asyncio
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.core.authentication import IdentityPrincipal
from app.core.authorization import AuthorizationDeniedError
from app.core.config import Settings
from app.core.tenancy import tenant_transaction
from app.email import campaigns, leads, public, schemas, service
from app.email.db import set_transport_factory
from app.email.errors import EmailError
from app.email.sending import run_campaign, send_confirmations
from app.email.transport import FakeTransport

ADMIN_DATABASE_URL = os.getenv("AURA_TEST_ADMIN_DATABASE_URL")
APP_DATABASE_URL = os.getenv("AURA_TEST_APP_DATABASE_URL")

pytestmark = pytest.mark.skipif(
    not ADMIN_DATABASE_URL or not APP_DATABASE_URL,
    reason="PostgreSQL email test URLs are not configured",
)

EMAIL_TABLES = (
    "email_settings",
    "contacts",
    "consents",
    "suppressions",
    "email_lists",
    "email_list_members",
    "signup_forms",
    "email_tokens",
    "email_campaigns",
    "email_messages",
    "email_events",
    "email_imports",
    "leads",
)
SETTINGS = Settings(
    email_secret_key="k" * 48,
    public_base_url="https://app.example.test",
    rate_limit_enabled=False,
    email_tenant_sends_per_minute=100000,
)
published: list[tuple] = []


async def publisher(*args, **kwargs) -> None:
    published.append((args, kwargs))


async def no_wait(_tenant_id: UUID) -> int:
    return 0


async def no_sleep(_seconds: float) -> None:
    return None


@dataclass(frozen=True)
class Env:
    sessions: async_sessionmaker[AsyncSession]
    admin: AsyncSession
    ta: UUID
    tb: UUID
    wa: UUID
    wb: UUID
    owner: IdentityPrincipal
    viewer: IdentityPrincipal
    fake: FakeTransport


@pytest_asyncio.fixture
async def env() -> AsyncIterator[Env]:
    assert ADMIN_DATABASE_URL and APP_DATABASE_URL
    environment = os.environ.copy()
    environment["AURA_MIGRATION_DATABASE_URL"] = ADMIN_DATABASE_URL
    migration = await asyncio.create_subprocess_exec(  # noqa: S603
        sys.executable,
        "-m",
        "alembic",
        "-c",
        "alembic.ini",
        "upgrade",
        "head",
        cwd=Path(__file__).parents[2],
        env=environment,
    )
    if await migration.wait() != 0:
        raise RuntimeError("migration failed")
    admin_engine = create_async_engine(ADMIN_DATABASE_URL)
    engine = create_async_engine(APP_DATABASE_URL)
    ta, tb, wa, wb = uuid4(), uuid4(), uuid4(), uuid4()
    suffix = uuid4().hex[:8]
    owner_id, viewer_id = uuid4(), uuid4()
    issuer = "https://identity.example.test/realms/aura"
    owner = IdentityPrincipal(subject=f"em-owner-{suffix}", issuer=issuer, audience="aura-api")
    viewer = IdentityPrincipal(subject=f"em-viewer-{suffix}", issuer=issuer, audience="aura-api")
    async with admin_engine.begin() as c:
        await c.execute(
            text(
                "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = "
                "'aura_test_app') THEN CREATE ROLE aura_test_app LOGIN PASSWORD 'aura-test' "
                "NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS; "
                "END IF; END $$"
            )
        )
        await c.execute(text("GRANT aura_runtime TO aura_test_app"))
        for uid, ident in ((owner_id, owner), (viewer_id, viewer)):
            await c.execute(
                text(
                    "INSERT INTO platform_users (id, identity_issuer, identity_subject, "
                    "email_normalized, display_name) VALUES (:id, :i, :s, :e, 'U')"
                ),
                {"id": uid, "i": ident.issuer, "s": ident.subject, "e": f"{uid}@example.test"},
            )
        await c.execute(
            text(
                "INSERT INTO organizations (id, slug, name) VALUES (:a, :sa, 'EA'), (:b, :sb, 'EB')"
            ),
            {"a": ta, "b": tb, "sa": f"ea-{suffix}", "sb": f"eb-{suffix}"},
        )
        await c.execute(
            text(
                "INSERT INTO workspaces (id, tenant_id, slug, name) VALUES "
                "(:wa, :a, 'main', 'A'), (:wb, :b, 'main', 'B')"
            ),
            {"wa": wa, "wb": wb, "a": ta, "b": tb},
        )
        for uid, role in ((owner_id, "owner"), (viewer_id, "viewer")):
            await c.execute(
                text(
                    "INSERT INTO memberships (id, tenant_id, workspace_id, user_id, status, role) "
                    "VALUES (:id, :t, :w, :u, 'active', :r)"
                ),
                {"id": uuid4(), "t": ta, "w": wa, "u": uid, "r": role},
            )
        plan, version = uuid4(), uuid4()
        await c.execute(
            text("INSERT INTO plans (id, code, name) VALUES (:id, :c, 'P')"),
            {"id": plan, "c": f"email-{suffix}"},
        )
        await c.execute(
            text(
                "INSERT INTO plan_versions (id, plan_id, version, status) VALUES (:id, :p, 1, 'active')"
            ),
            {"id": version, "p": plan},
        )
        # Other live tests clear entitlement_definitions, so do not rely on the migration seed.
        await c.execute(
            text(
                "INSERT INTO entitlement_definitions (key, unit, description) "
                "VALUES ('emails.monthly', 'email', 'Emails') ON CONFLICT DO NOTHING"
            )
        )
        await c.execute(
            text(
                "INSERT INTO plan_entitlements (plan_version_id, entitlement_key, enabled, "
                "limit_mode, limit_value) VALUES (:v, 'emails.monthly', true, 'finite', 2)"
            ),
            {"v": version},
        )
        for tenant in (ta, tb):
            await c.execute(
                text(
                    "INSERT INTO subscriptions (id, tenant_id, plan_version_id, status, "
                    "current_period_start, current_period_end) VALUES (:id, :t, :v, 'active', "
                    "now() - interval '1 day', now() + interval '1 day')"
                ),
                {"id": uuid4(), "t": tenant, "v": version},
            )
    fake = FakeTransport()
    set_transport_factory(lambda _config: fake)
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    async with async_sessionmaker(admin_engine, expire_on_commit=False)() as admin_session:
        yield Env(sessions, admin_session, ta, tb, wa, wb, owner, viewer, fake)
    set_transport_factory(None)
    await engine.dispose()
    await admin_engine.dispose()


def _settings_body() -> schemas.EmailSettingsUpdate:
    return schemas.EmailSettingsUpdate(
        sender_name="Acme News",
        sender_email="news@acme.example.test",
        postal_address="1 Main Street, Springfield, 12345",
        smtp=schemas.SmtpSettings(
            host="smtp.example.test", port=587, username="u", password="smtp-secret-pw"
        ),
    )


async def _configure(env: Env) -> None:
    async with env.sessions() as s:
        await service.put_email_settings(
            s, SETTINGS, env.owner, env.ta, env.wa, _settings_body(), f"set-{uuid4()}"
        )


def _links(env: Env, kind: str) -> list[str]:
    found = []
    for message in env.fake.sent:
        body = message.get_body(("plain",)).get_content()
        found += re.findall(rf"/public/{kind}\?token=(\S+)", body)
    return found


async def test_double_opt_in_campaign_unsubscribe_and_erasure(env: Env) -> None:
    await _configure(env)
    async with env.sessions() as s:
        # Settings never expose the password; the viewer cannot read or change them.
        view = await service.get_email_settings(s, env.owner, env.ta, env.wa)
        assert view["smtp"]["password_configured"] is True and "smtp-secret-pw" not in str(view)
    async with env.sessions() as s:
        with pytest.raises(AuthorizationDeniedError):
            await service.get_email_settings(s, env.viewer, env.ta, env.wa)
    async with env.sessions() as s:
        mailing, _ = await service.create_list(
            s, env.owner, env.ta, env.wa, schemas.ListCreate(name="News"), f"l-{uuid4()}"
        )
    async with env.sessions() as s:
        form, _ = await service.create_form(
            s,
            env.owner,
            env.ta,
            env.wa,
            schemas.FormCreate(
                name="Footer",
                list_id=mailing["id"],
                consent_texts={"v1": "I agree to receive the newsletter."},
                current_consent_version="v1",
            ),
            f"f-{uuid4()}",
        )
    token = form["token"]
    assert "token_hash" not in form
    request = schemas.SubscribeRequest(
        email="Reader@Example.test", name="Reader", consent_text_version="v1"
    )

    async def subscribe() -> None:
        async with env.sessions() as s:
            await public.subscribe(
                s, SETTINGS, token, request, origin=None, client_ip="203.0.113.9",
                user_agent="pytest", publisher=publisher,
            )  # fmt: skip

    with pytest.raises(EmailError) as unknown:
        async with env.sessions() as s:
            await public.subscribe(
                s, SETTINGS, "fm_unknown", request, origin=None, client_ip=None, user_agent=None
            )
    assert unknown.value.status_code == 404
    await subscribe()
    await subscribe()  # inside the resend window: no second pending consent
    async with env.sessions() as s:
        listing = await service.list_contacts(
            s, SETTINGS, env.owner, env.ta, env.wa,
            q="reader@example.test", status=None, list_id=None, limit=10, offset=0,
        )  # fmt: skip
    assert listing["total"] == 1 and listing["items"][0]["newsletter_consent"] == "pending"
    contact_id = listing["items"][0]["id"]

    # Never sent to a pending contact: no consent, no message.
    async with env.sessions() as s:
        draft, _ = await campaigns.create_campaign(
            s, env.owner, env.ta, env.wa,
            schemas.CampaignCreate(
                name="c0", subject="Hello", list_id=mailing["id"], body_text="Body text"
            ),
            f"c0-{uuid4()}",
        )  # fmt: skip
        await campaigns.schedule_campaign(
            s, SETTINGS, env.owner, env.ta, env.wa, draft["id"],
            schemas.CampaignSchedule(version=draft["version"]), f"s0-{uuid4()}", publisher=publisher,
        )  # fmt: skip
    await run_campaign(
        env.sessions, SETTINGS, env.ta, env.wa, draft["id"], limiter=no_wait, sleep=no_sleep
    )
    assert env.fake.sent == []
    async with env.sessions() as s:
        stats = await campaigns.campaign_stats(s, env.owner, env.ta, env.wa, draft["id"])
    assert stats["skipped_reasons"] == {"no_consent": 1} and stats["status"] == "sent"

    # Confirmation email carries a signed token; wrong-tenant/forged tokens are inert.
    async with env.sessions() as s:
        async with tenant_transaction(s, env.ta, env.wa):
            consent = (
                await s.execute(text("SELECT id FROM consents WHERE status = 'pending'"))
            ).scalar_one()
    await send_confirmations(
        env.sessions,
        SETTINGS,
        env.ta,
        env.wa,
        {"consent_id": str(consent)},
        limiter=no_wait,
        sleep=no_sleep,
    )
    (confirm_token,) = _links(env, "confirm")
    async with env.sessions() as s:
        assert (
            await public.confirm(s, SETTINGS, "v1.c.1.x.y", client_ip=None, user_agent=None)
            == "invalid"
        )
    async with env.sessions() as s:
        assert (
            await public.confirm(
                s, SETTINGS, confirm_token, client_ip="198.51.100.4", user_agent="pytest"
            )
            == "confirmed"
        )
    async with env.sessions() as s:
        assert (
            await public.confirm(s, SETTINGS, confirm_token, client_ip=None, user_agent=None)
            == "already_confirmed"
        )
    async with env.sessions() as s:
        async with tenant_transaction(s, env.ta, env.wa):
            history = (
                await s.execute(
                    text(
                        "SELECT status, evidence FROM consents WHERE contact_id = :c ORDER BY seq"
                    ),
                    {"c": contact_id},
                )
            ).all()
    assert [h.status for h in history] == ["pending", "granted"]
    assert history[1].evidence["confirm_ip_prefix"] == "198.51.100.0/24"
    assert "198.51.100.4" not in json.dumps(history[1].evidence)

    # Consented contact is sent exactly once, with RFC 8058 headers and the postal footer.
    env.fake.sent.clear()
    async with env.sessions() as s:
        live, _ = await campaigns.create_campaign(
            s, env.owner, env.ta, env.wa,
            schemas.CampaignCreate(name="c1", subject="News", list_id=mailing["id"], body_text="Hi"),
            f"c1-{uuid4()}",
        )  # fmt: skip
        await campaigns.schedule_campaign(
            s, SETTINGS, env.owner, env.ta, env.wa, live["id"],
            schemas.CampaignSchedule(version=live["version"]), f"s1-{uuid4()}", publisher=publisher,
        )  # fmt: skip
    for _ in range(2):
        await run_campaign(
            env.sessions, SETTINGS, env.ta, env.wa, live["id"], limiter=no_wait, sleep=no_sleep
        )
    (message,) = env.fake.sent
    assert message["List-Unsubscribe-Post"] == "List-Unsubscribe=One-Click"
    assert "/public/unsubscribe?token=" in message["List-Unsubscribe"]
    assert "1 Main Street" in message.get_body(("plain",)).get_content()
    (unsubscribe_token,) = _links(env, "unsubscribe")

    # A stale version is a version_conflict; a non-draft campaign stays campaign_not_schedulable.
    async with env.sessions() as s:
        fresh, _ = await campaigns.create_campaign(
            s, env.owner, env.ta, env.wa,
            schemas.CampaignCreate(name="c2", subject="Later", list_id=mailing["id"], body_text="Hi"),
            f"c2-{uuid4()}",
        )  # fmt: skip
        with pytest.raises(EmailError) as stale:
            await campaigns.schedule_campaign(
                s, SETTINGS, env.owner, env.ta, env.wa, fresh["id"],
                schemas.CampaignSchedule(version=fresh["version"] + 5), f"s2-{uuid4()}",
                publisher=publisher,
            )  # fmt: skip
        assert (stale.value.code, stale.value.status_code) == ("version_conflict", 409)
    async with env.sessions() as s:
        with pytest.raises(EmailError) as wrong_state:
            await campaigns.schedule_campaign(
                s, SETTINGS, env.owner, env.ta, env.wa, live["id"],
                schemas.CampaignSchedule(version=live["version"] + 5), f"s3-{uuid4()}",
                publisher=publisher,
            )  # fmt: skip
        assert wrong_state.value.code == "campaign_not_schedulable"

    # Unsubscribe is immutable suppression; resubscribing is silently ignored (no enumeration).
    async with env.sessions() as s:
        assert (
            await public.unsubscribe(
                s, SETTINGS, unsubscribe_token, client_ip=None, user_agent=None
            )
            == "unsubscribed"
        )
    await subscribe()
    async with env.sessions() as s:
        async with tenant_transaction(s, env.ta, env.wa):
            statuses = (
                (
                    await s.execute(
                        text("SELECT status FROM consents WHERE contact_id = :c ORDER BY seq"),
                        {"c": contact_id},
                    )
                )
                .scalars()
                .all()
            )
            assert statuses == ["pending", "granted", "withdrawn"]
            assert (await s.execute(text("SELECT count(*) FROM suppressions"))).scalar_one() == 1
            with pytest.raises(DBAPIError):
                await s.execute(text("DELETE FROM suppressions"))
    async with env.sessions() as s:
        async with tenant_transaction(s, env.ta, env.wa):
            with pytest.raises(DBAPIError):
                await s.execute(text("UPDATE consents SET status = 'granted'"))

    # Viewers see masked addresses; export then erase removes PII but keeps the hash.
    async with env.sessions() as s:
        masked = await service.list_contacts(
            s, SETTINGS, env.viewer, env.ta, env.wa,
            q=None, status=None, list_id=None, limit=10, offset=0,
        )  # fmt: skip
    assert masked["items"][0]["email"] == "r***@example.test"
    async with env.sessions() as s:
        exported = await service.export_contact(s, env.owner, env.ta, env.wa, contact_id)
        assert exported["contact"]["email"] == "reader@example.test" and exported["consents"]
    async with env.sessions() as s:
        await service.erase_contact(s, env.owner, env.ta, env.wa, contact_id, f"er-{uuid4()}")
    async with env.sessions() as s:
        async with tenant_transaction(s, env.ta, env.wa):
            assert (await s.execute(text("SELECT count(*) FROM contacts"))).scalar_one() == 0
            assert (await s.execute(text("SELECT count(*) FROM consents"))).scalar_one() == 0
            assert (await s.execute(text("SELECT count(*) FROM suppressions"))).scalar_one() == 1


async def test_import_requires_attestation_quota_and_webhook(env: Env) -> None:
    await _configure(env)
    async with env.sessions() as s:
        mailing, _ = await service.create_list(
            s, env.owner, env.ta, env.wa, schemas.ListCreate(name="Imp"), f"l-{uuid4()}"
        )
    csv_text = "email,name\na@example.test,A\nb@example.test,B\nc@example.test,C\nnot-an-email,X\n"
    with pytest.raises(Exception):  # noqa: B017 - schema rejects a short attestation
        schemas.ImportCreate(
            list_id=mailing["id"], csv_text=csv_text, attested=True, attestation_text="short"
        )
    attestation = "I attest that every person in this file consented to receive this newsletter."
    async with env.sessions() as s:
        with pytest.raises(EmailError):
            await service.import_contacts(
                s, SETTINGS, env.owner, env.ta, env.wa,
                schemas.ImportCreate(list_id=mailing["id"], csv_text=csv_text, attested=False, attestation_text=attestation),
                f"i0-{uuid4()}", publisher=publisher,
            )  # fmt: skip
    async with env.sessions() as s:
        result, created = await service.import_contacts(
            s, SETTINGS, env.owner, env.ta, env.wa,
            schemas.ImportCreate(
                list_id=mailing["id"], csv_text=csv_text, attested=True,
                attestation_text=attestation, require_double_opt_in=False,
            ),
            "import-key-1", publisher=publisher,
        )  # fmt: skip
    assert created and (result["imported"], result["invalid"]) == (3, 1)
    async with env.sessions() as s:
        _, replay_created = await service.import_contacts(
            s, SETTINGS, env.owner, env.ta, env.wa,
            schemas.ImportCreate(
                list_id=mailing["id"], csv_text=csv_text, attested=True,
                attestation_text=attestation, require_double_opt_in=False,
            ),
            "import-key-1", publisher=publisher,
        )  # fmt: skip
    assert not replay_created

    async with env.sessions() as s:
        campaign, _ = await campaigns.create_campaign(
            s, env.owner, env.ta, env.wa,
            schemas.CampaignCreate(name="q", subject="S", list_id=mailing["id"], body_text="B"),
            f"cq-{uuid4()}",
        )  # fmt: skip
        await campaigns.schedule_campaign(
            s, SETTINGS, env.owner, env.ta, env.wa, campaign["id"],
            schemas.CampaignSchedule(version=1), f"sq-{uuid4()}", publisher=publisher,
        )  # fmt: skip
    await run_campaign(
        env.sessions, SETTINGS, env.ta, env.wa, campaign["id"], limiter=no_wait, sleep=no_sleep
    )
    assert len(env.fake.sent) == 2  # emails.monthly limit is 2 in this fixture
    async with env.sessions() as s:
        stats = await campaigns.campaign_stats(s, env.owner, env.ta, env.wa, campaign["id"])
    assert stats["status"] == "failed" and stats["skipped_reasons"] == {"quota_exceeded": 1}

    # Webhook: bad signature is rejected; a signed bounce suppresses the recipient.
    async with env.sessions() as s:
        hook = await service.rotate_webhook(s, SETTINGS, env.owner, env.ta, env.wa, f"wh-{uuid4()}")
    path_token = hook["webhook_path"].rsplit("/", 1)[1]
    provider_id = str(env.fake.sent[0]["Message-ID"]).strip("<>")
    body = json.dumps({"events": [{"type": "bounce", "provider_message_id": provider_id}]}).encode()
    replay_store = _ReplayStore()
    stamp = str(int(time.time()))
    async with env.sessions() as s:
        with pytest.raises(EmailError) as bad:
            await public.ingest_webhook(
                s, SETTINGS, path_token, body, "sha256=00", stamp, replay_store=replay_store
            )
    assert bad.value.status_code == 401
    secret = hook["signing_secret"].encode()
    signature = (
        "sha256=" + hmac.new(secret, stamp.encode() + b"." + body, hashlib.sha256).hexdigest()
    )
    async with env.sessions() as s:
        result = await public.ingest_webhook(
            s, SETTINGS, path_token, body, signature, stamp, replay_store=replay_store
        )
    assert result["recorded"] == 1
    # Replay of the identical signed delivery is rejected; a stale timestamp is rejected.
    async with env.sessions() as s:
        with pytest.raises(EmailError) as replay:
            await public.ingest_webhook(
                s, SETTINGS, path_token, body, signature, stamp, replay_store=replay_store
            )
    assert replay.value.status_code == 409
    stale = str(int(time.time()) - 3600)
    stale_sig = (
        "sha256=" + hmac.new(secret, stale.encode() + b"." + body, hashlib.sha256).hexdigest()
    )
    async with env.sessions() as s:
        with pytest.raises(EmailError) as old:
            await public.ingest_webhook(
                s, SETTINGS, path_token, body, stale_sig, stale, replay_store=replay_store
            )
    assert old.value.status_code == 401
    async with env.sessions() as s:
        async with tenant_transaction(s, env.ta, env.wa):
            reasons = (await s.execute(text("SELECT reason FROM suppressions"))).scalars().all()
    assert reasons == ["bounced"]


class _ReplayStore:
    def __init__(self) -> None:
        self.keys: set[str] = set()

    async def set(self, key: str, value: str, ex: int, nx: bool) -> bool | None:
        if key in self.keys:
            return None
        self.keys.add(key)
        return True


async def test_leads_require_consent(env: Env) -> None:
    await _configure(env)
    async with env.sessions() as s:
        mailing, _ = await service.create_list(
            s, env.owner, env.ta, env.wa, schemas.ListCreate(name="Lead"), f"l-{uuid4()}"
        )
    async with env.sessions() as s:
        await service.import_contacts(
            s, SETTINGS, env.owner, env.ta, env.wa,
            schemas.ImportCreate(
                list_id=mailing["id"], csv_text="email\nlead@example.test\n", attested=True,
                attestation_text="I attest that every person in this file consented to email.",
            ),
            f"il-{uuid4()}", publisher=publisher,
        )  # fmt: skip
    async with env.sessions() as s:
        contact = (
            await service.list_contacts(
                s, SETTINGS, env.owner, env.ta, env.wa,
                q=None, status=None, list_id=None, limit=10, offset=0,
            )
        )["items"][0]  # fmt: skip
    async with env.sessions() as s:  # pending (double opt-in required) => no lead
        with pytest.raises(EmailError) as denied:
            await leads.create_lead(
                s,
                env.owner,
                env.ta,
                env.wa,
                schemas.LeadCreate(contact_id=contact["id"]),
                f"ld-{uuid4()}",
            )
    assert denied.value.code == "consent_required"


async def test_cross_tenant_denial(env: Env) -> None:
    """Tenant A's owner has no access to tenant B; B-scoped SQL sees none of A's rows."""
    await _configure(env)
    async with env.sessions() as s:
        mailing, _ = await service.create_list(
            s, env.owner, env.ta, env.wa, schemas.ListCreate(name="X"), f"l-{uuid4()}"
        )
        form, _ = await service.create_form(
            s, env.owner, env.ta, env.wa,
            schemas.FormCreate(
                name="f", list_id=mailing["id"], consent_texts={"v1": "ok"},
                current_consent_version="v1",
            ),
            f"f-{uuid4()}",
        )  # fmt: skip
        draft, _ = await campaigns.create_campaign(
            s, env.owner, env.ta, env.wa,
            schemas.CampaignCreate(name="c", subject="s", list_id=mailing["id"], body_text="b"),
            f"c-{uuid4()}",
        )  # fmt: skip
    await subscribe_for_row(env, form["token"], mailing)
    owner, ta, tb, wb = env.owner, env.ta, env.tb, env.wb
    random_id = uuid4()
    probes = [
        service.get_email_settings(env.sessions(), owner, tb, wb),
        service.list_lists(env.sessions(), owner, tb, wb),
        service.list_forms(env.sessions(), owner, tb, wb),
        service.list_contacts(
            env.sessions(),
            SETTINGS,
            owner,
            tb,
            wb,
            q=None,
            status=None,
            list_id=None,
            limit=5,
            offset=0,
        ),
        service.get_contact(env.sessions(), owner, tb, wb, random_id),
        service.export_contact(env.sessions(), owner, tb, wb, random_id),
        service.erase_contact(env.sessions(), owner, tb, wb, random_id, "k"),
        service.list_imports(env.sessions(), owner, tb, wb),
        campaigns.list_campaigns(env.sessions(), owner, tb, wb, None, 5, 0),
        campaigns.get_campaign(env.sessions(), owner, tb, wb, draft["id"]),
        campaigns.cancel_campaign(env.sessions(), owner, tb, wb, draft["id"], "k"),
        leads.list_leads(
            env.sessions(), owner, tb, wb, stage=None, product_id=None, limit=5, offset=0
        ),
    ]
    for probe in probes:
        with pytest.raises(AuthorizationDeniedError):
            await probe
    # Same-tenant wrong workspace id must also be denied.
    async with env.sessions() as s:
        with pytest.raises(AuthorizationDeniedError):
            await service.list_lists(s, owner, ta, wb)
    # RLS: under tenant B context none of tenant A's rows are visible or writable.
    async with env.sessions() as s:
        async with tenant_transaction(s, tb, wb):
            for table in EMAIL_TABLES:
                count = (await s.execute(text(f'SELECT count(*) FROM "{table}"'))).scalar_one()  # noqa: S608
                assert count == 0, table
    async with env.sessions() as s:
        with pytest.raises(DBAPIError):
            async with tenant_transaction(s, tb, wb):
                await s.execute(
                    text(
                        "INSERT INTO email_lists (id, tenant_id, workspace_id, name, idempotency_key) "
                        "VALUES (:id, :t, :w, 'sneak', 'k')"
                    ),
                    {"id": uuid4(), "t": ta, "w": env.wa},
                )
    # A's form token creates data only in A, never B.
    async with env.sessions() as s:
        async with tenant_transaction(s, tb, wb):
            assert (await s.execute(text("SELECT count(*) FROM contacts"))).scalar_one() == 0
    # Token lookups are token-keyed and do not leak across tenants.
    async with env.sessions() as s:
        assert (
            await public.unsubscribe(
                s, SETTINGS, "v1.u.9999999999.x.y", client_ip=None, user_agent=None
            )
            == "invalid"
        )


async def subscribe_for_row(env: Env, token: str, mailing: dict) -> None:
    async with env.sessions() as s:
        await public.subscribe(
            s, SETTINGS, token,
            schemas.SubscribeRequest(email="x@example.test", consent_text_version="v1"),
            origin=None, client_ip=None, user_agent=None, publisher=publisher,
        )  # fmt: skip
