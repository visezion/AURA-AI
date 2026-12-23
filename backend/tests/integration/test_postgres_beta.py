# ruff: noqa: S105, S106, S608, E501
"""Live-PostgreSQL tests for the private beta waitlist and in-app feedback (docs/BETA.md).

Skipped unless AURA_TEST_ADMIN_DATABASE_URL and AURA_TEST_APP_DATABASE_URL are set (CI sets them).
Covers cross-tenant denial for feedback, the public form's honeypot / origin / consent / rate
limit, double opt-in, erasure and export, and platform-admin role boundaries.
"""

import asyncio
import os
import re
import sys
from collections.abc import AsyncIterator
from dataclasses import dataclass
from pathlib import Path
from uuid import UUID, uuid4

import httpx
import pytest
import pytest_asyncio
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from app.api.deps import request_identity
from app.beta import service as beta_service
from app.core import lifecycle
from app.core.authentication import IdentityPrincipal
from app.core.config import Settings, get_settings
from app.core.database import get_database_session
from app.core.ratelimit import RateDecision
from app.core.tenancy import tenant_transaction
from app.email.transport import FakeTransport
from app.main import app

ADMIN_DATABASE_URL = os.getenv("AURA_TEST_ADMIN_DATABASE_URL")
APP_DATABASE_URL = os.getenv("AURA_TEST_APP_DATABASE_URL")

pytestmark = pytest.mark.skipif(
    not ADMIN_DATABASE_URL or not APP_DATABASE_URL,
    reason="PostgreSQL beta test URLs are not configured",
)
ISSUER = "https://identity.example.test/realms/aura"
ORIGIN = {"Origin": "http://test"}


@dataclass
class Env:
    engine: AsyncEngine
    admin: AsyncEngine
    suffix: str
    tenant_a: UUID
    tenant_b: UUID
    workspace_a: UUID
    workspace_b: UUID
    users: dict[str, UUID]
    identities: dict[str, IdentityPrincipal]
    current: dict[str, IdentityPrincipal]
    overrides: dict

    @property
    def sessions(self) -> async_sessionmaker[AsyncSession]:
        return async_sessionmaker(self.engine, expire_on_commit=False)

    def settings(self) -> Settings:
        values = {
            "platform_admin_enabled": True,
            "public_base_url": "http://test",
            "rate_limit_enabled": False,
        }
        return Settings(**{**values, **self.overrides})

    def email(self, label: str = "applicant") -> str:
        return f"{label}-{uuid4().hex[:8]}-{self.suffix}@beta-itest.example.test"

    def as_user(self, name: str) -> None:
        self.current["identity"] = self.identities[name]


@pytest_asyncio.fixture
async def env() -> AsyncIterator[Env]:
    assert ADMIN_DATABASE_URL and APP_DATABASE_URL
    environment = os.environ.copy()
    environment["AURA_MIGRATION_DATABASE_URL"] = ADMIN_DATABASE_URL
    migration = await asyncio.create_subprocess_exec(  # noqa: S603
        sys.executable, "-m", "alembic", "-c", "alembic.ini", "upgrade", "head",
        cwd=Path(__file__).parents[2],
        env=environment,
    )  # fmt: skip
    if await migration.wait() != 0:
        raise RuntimeError("migration failed")
    admin = create_async_engine(ADMIN_DATABASE_URL)
    suffix = uuid4().hex[:8]
    tenant_a, tenant_b, workspace_a, workspace_b = uuid4(), uuid4(), uuid4(), uuid4()
    names = ("owner_a", "viewer_a", "owner_b", "super", "support", "readonly")
    users = {name: uuid4() for name in names}
    identities = {
        name: IdentityPrincipal(subject=f"{name}-{suffix}", issuer=ISSUER, audience="aura-api")
        for name in names
    }
    async with admin.begin() as c:
        await c.execute(
            text(
                """
                DO $$ BEGIN
                    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aura_test_app') THEN
                        CREATE ROLE aura_test_app LOGIN PASSWORD 'aura-test' NOSUPERUSER
                            NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
                    END IF;
                END $$
                """
            )
        )
        await c.execute(text("GRANT aura_runtime TO aura_test_app"))
        for name, user in users.items():
            await c.execute(
                text(
                    "INSERT INTO platform_users (id, identity_issuer, identity_subject, "
                    "email_normalized, display_name) VALUES (:id, :i, :s, :e, :n)"
                ),
                {
                    "id": user,
                    "i": ISSUER,
                    "s": identities[name].subject,
                    "e": f"{name}-{suffix}@example.test",
                    "n": name,
                },
            )
        await c.execute(
            text(
                "INSERT INTO organizations (id, slug, name) VALUES (:a, :sa, 'Beta A'), "
                "(:b, :sb, 'Beta B')"
            ),
            {"a": tenant_a, "b": tenant_b, "sa": f"bta-{suffix}", "sb": f"btb-{suffix}"},
        )
        await c.execute(
            text(
                "INSERT INTO workspaces (id, tenant_id, slug, name) VALUES (:wa, :a, 'main', 'A'),"
                " (:wb, :b, 'main', 'B')"
            ),
            {"wa": workspace_a, "wb": workspace_b, "a": tenant_a, "b": tenant_b},
        )
        for user, tenant, workspace, role in (
            (users["owner_a"], tenant_a, workspace_a, "owner"),
            (users["viewer_a"], tenant_a, workspace_a, "viewer"),
            (users["owner_b"], tenant_b, workspace_b, "owner"),
        ):
            await c.execute(
                text(
                    "INSERT INTO memberships (id, tenant_id, workspace_id, user_id, status, role) "
                    "VALUES (:id, :t, :w, :u, 'active', :r)"
                ),
                {"id": uuid4(), "t": tenant, "w": workspace, "u": user, "r": role},
            )
        for name, role in (
            ("super", "super_admin"),
            ("support", "support"),
            ("readonly", "readonly"),
        ):
            await c.execute(
                text("INSERT INTO platform_admins (id, user_id, role) VALUES (:id, :u, :r)"),
                {"id": uuid4(), "u": users[name], "r": role},
            )
    engine = create_async_engine(APP_DATABASE_URL, pool_size=4, max_overflow=0)
    state = Env(
        engine, admin, suffix, tenant_a, tenant_b, workspace_a, workspace_b, users, identities,
        {"identity": identities["owner_a"]}, {},
    )  # fmt: skip

    async def override_session() -> AsyncIterator[AsyncSession]:
        async with state.sessions() as session:
            yield session

    app.dependency_overrides[request_identity] = lambda: state.current["identity"]
    app.dependency_overrides[get_database_session] = override_session
    app.dependency_overrides[get_settings] = state.settings
    yield state
    app.dependency_overrides.clear()
    async with admin.begin() as c:
        await c.execute(
            text("DELETE FROM organizations WHERE id IN (:a, :b)"), {"a": tenant_a, "b": tenant_b}
        )
        await c.execute(
            text("DELETE FROM beta_requests WHERE email LIKE '%beta-itest.example.test'")
        )
        await c.execute(
            text("DELETE FROM platform_audit_events WHERE actor_user_id = ANY(:u)"),
            {"u": list(users.values())},
        )
        await c.execute(
            text("DELETE FROM platform_admins WHERE user_id = ANY(:u)"), {"u": list(users.values())}
        )
        await c.execute(
            text("DELETE FROM platform_users WHERE id = ANY(:u)"), {"u": list(users.values())}
        )
    await engine.dispose()
    await admin.dispose()


def client() -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


def idem() -> dict[str, str]:
    return {"Idempotency-Key": uuid4().hex}


def form(env: Env, **overrides) -> dict:
    return {
        "name": "Ada Tester",
        "email": env.email(),
        "company": "Example Co",
        "website": "example.com",
        "interest": "Marketing a developer tool",
        "consent": True,
        "consent_text_version": beta_service.CURRENT_CONSENT_VERSION,
        "hp": "",
        **overrides,
    }


async def scalar(env: Env, sql: str, params: dict | None = None):
    async with env.admin.connect() as c:
        return (await c.execute(text(sql), params or {})).scalar_one_or_none()


async def request_status(env: Env, email: str) -> str | None:
    return await scalar(env, "SELECT status FROM beta_requests WHERE email = :e", {"e": email})


# --- public beta form ------------------------------------------------------------------------


async def test_public_form_stores_unconfirmed_when_no_platform_sender(env: Env) -> None:
    body = form(env)
    async with client() as http:
        consent = (await http.get("/api/v1/public/beta/consent")).json()
        assert consent["version"] == beta_service.CURRENT_CONSENT_VERSION
        assert consent["confirmation_email"] is False
        response = await http.post("/api/v1/public/beta", json=body, headers=ORIGIN)
    assert response.status_code == 202
    assert response.json() == {"status": "received", "confirmation_email": False}
    assert await request_status(env, body["email"]) == "unconfirmed"
    stored = await scalar(
        env,
        "SELECT consent_text_sha256 FROM beta_requests WHERE email = :e",
        {"e": body["email"]},
    )
    assert stored and len(stored) == 64


async def test_honeypot_origin_consent_and_validation(env: Env) -> None:
    async with client() as http:
        trap = form(env, hp="http://spam.example")
        r = await http.post("/api/v1/public/beta", json=trap, headers=ORIGIN)
        assert r.status_code == 202  # looks accepted, nothing stored
        assert await request_status(env, trap["email"]) is None

        foreign = form(env)
        r = await http.post(
            "/api/v1/public/beta", json=foreign, headers={"Origin": "https://evil.test"}
        )
        assert r.status_code == 403 and r.json()["detail"]["code"] == "origin_denied"
        assert await request_status(env, foreign["email"]) is None

        for payload, code in (
            (form(env, consent=False), "consent_required"),
            (form(env, consent_text_version="nope"), "consent_version_unknown"),
            (form(env, email="not an email"), "invalid_email"),
        ):
            r = await http.post("/api/v1/public/beta", json=payload, headers=ORIGIN)
            assert r.status_code == 422 and r.json()["detail"]["code"] == code
            assert await request_status(env, payload["email"]) is None
        r = await http.post(
            "/api/v1/public/beta", json={**form(env), "website": "ftp://x"}, headers=ORIGIN
        )
        assert r.status_code == 422
        r = await http.post("/api/v1/public/beta", json={**form(env), "extra": 1}, headers=ORIGIN)
        assert r.status_code == 422


async def test_public_form_is_rate_limited_per_client(env: Env, monkeypatch) -> None:
    env.overrides["rate_limit_enabled"] = True
    seen: list[str] = []

    async def fake_consume(client, settings, subject, klass, method):
        seen.append(subject)
        return RateDecision(allowed=len(seen) <= 2)

    monkeypatch.setattr(beta_service, "consume", fake_consume)
    monkeypatch.setattr(beta_service, "get_cache", lambda: None)
    async with client() as http:
        codes = [
            (await http.post("/api/v1/public/beta", json=form(env), headers=ORIGIN)).status_code
            for _ in range(3)
        ]
    assert codes == [202, 202, 429]
    assert all(subject.startswith("beta-ip-") for subject in seen)


async def test_duplicate_email_is_uniform_and_stores_one_row(env: Env) -> None:
    body = form(env)
    async with client() as http:
        first = await http.post("/api/v1/public/beta", json=body, headers=ORIGIN)
        second = await http.post(
            "/api/v1/public/beta", json={**body, "name": "Someone Else"}, headers=ORIGIN
        )
    assert first.status_code == second.status_code == 202 and first.json() == second.json()
    count = await scalar(
        env, "SELECT count(*) FROM beta_requests WHERE email = :e", {"e": body["email"]}
    )
    assert count == 1
    assert (
        await scalar(env, "SELECT name FROM beta_requests WHERE email = :e", {"e": body["email"]})
        == "Ada Tester"
    )


async def test_double_opt_in_confirm_and_public_erasure(env: Env, monkeypatch) -> None:
    env.overrides.update(
        platform_mail_host="mail.example.test", platform_mail_from="beta@example.test"
    )
    fake = FakeTransport()
    monkeypatch.setattr(beta_service, "_transport", lambda settings: fake)
    body = form(env)
    async with client() as http:
        r = await http.post("/api/v1/public/beta", json=body, headers=ORIGIN)
        assert r.json()["confirmation_email"] is True
        assert len(fake.sent) == 1 and str(fake.sent[0]["To"]) == body["email"]
        content = fake.sent[0].get_content()
        confirm = re.search(r"/api/v1/public/beta/confirm\?token=([\w-]+)", content)
        erase = re.search(r"/api/v1/public/beta/erase\?token=([\w-]+)", content)
        assert confirm and erase
        assert await scalar(
            env,
            "SELECT confirmation_sent_at IS NOT NULL FROM beta_requests WHERE email = :e",
            {"e": body["email"]},
        )

        assert (
            await http.get("/api/v1/public/beta/confirm", params={"token": "x" * 40})
        ).status_code == 400
        ok = await http.get("/api/v1/public/beta/confirm", params={"token": confirm.group(1)})
        assert ok.status_code == 200
        assert await request_status(env, body["email"]) == "confirmed"
        again = await http.get("/api/v1/public/beta/confirm", params={"token": confirm.group(1)})
        assert again.status_code == 200

        # GET never erases (link scanners); POST does, once.
        page = await http.get("/api/v1/public/beta/erase", params={"token": erase.group(1)})
        assert page.status_code == 200 and "<form" in page.text
        assert await request_status(env, body["email"]) == "confirmed"
        assert (
            await http.post("/api/v1/public/beta/erase", params={"token": "y" * 40})
        ).status_code == 400
        done = await http.post("/api/v1/public/beta/erase", params={"token": erase.group(1)})
        assert done.status_code == 200
        assert await request_status(env, body["email"]) is None
        assert (
            await http.post("/api/v1/public/beta/erase", params={"token": erase.group(1)})
        ).status_code == 400
    audited = await scalar(
        env,
        "SELECT count(*) FROM platform_audit_events WHERE action = 'beta_request.erase' AND actor_role = 'public'",
    )
    assert audited >= 1


async def test_expired_confirmation_token_is_invalid(env: Env, monkeypatch) -> None:
    env.overrides.update(
        platform_mail_host="mail.example.test", platform_mail_from="beta@example.test"
    )
    fake = FakeTransport()
    monkeypatch.setattr(beta_service, "_transport", lambda settings: fake)
    body = form(env)
    async with client() as http:
        await http.post("/api/v1/public/beta", json=body, headers=ORIGIN)
        token = re.search(r"confirm\?token=([\w-]+)", fake.sent[0].get_content()).group(1)  # type: ignore[union-attr]
        async with env.admin.begin() as c:
            await c.execute(
                text(
                    "UPDATE beta_requests SET confirm_expires_at = now() - interval '1 minute' WHERE email = :e"
                ),
                {"e": body["email"]},
            )
        assert (
            await http.get("/api/v1/public/beta/confirm", params={"token": token})
        ).status_code == 400
    assert await request_status(env, body["email"]) == "unconfirmed"


async def test_runtime_role_cannot_read_beta_requests_directly(env: Env) -> None:
    async with env.sessions() as session:
        with pytest.raises(DBAPIError):
            async with tenant_transaction(session, env.tenant_a):
                await session.execute(text("SELECT count(*) FROM beta_requests"))


# --- platform admin review -------------------------------------------------------------------


async def test_admin_review_roles_audit_idempotency_export_and_erase(env: Env) -> None:
    body = form(env)
    async with client() as http:
        await http.post("/api/v1/public/beta", json=body, headers=ORIGIN)
        # a tenant owner and a readonly admin are not reviewers
        env.as_user("owner_a")
        assert (await http.get("/api/v1/admin/beta-requests")).status_code == 403
        env.as_user("readonly")
        listing = (
            await http.get("/api/v1/admin/beta-requests", params={"status": "unconfirmed"})
        ).json()
        item = next(i for i in listing["items"] if i["email"] == body["email"])
        assert item["status"] == "unconfirmed" and "confirm_token_hash" not in item
        rid = item["id"]
        payload = {"decision": "approved", "note": "good fit for the beta"}
        assert (
            await http.post(
                f"/api/v1/admin/beta-requests/{rid}/review", json=payload, headers=idem()
            )
        ).status_code == 403
        assert (await http.get(f"/api/v1/admin/beta-requests/{rid}/export")).status_code == 403

        env.as_user("support")
        key = idem()
        r = await http.post(f"/api/v1/admin/beta-requests/{rid}/review", json=payload, headers=key)
        assert r.status_code == 200 and r.json() == {"applied": True, "idempotent_replay": False}
        r = await http.post(f"/api/v1/admin/beta-requests/{rid}/review", json=payload, headers=key)
        assert r.json() == {"applied": False, "idempotent_replay": True}
        assert await request_status(env, body["email"]) == "approved"
        assert (
            await http.post(
                f"/api/v1/admin/beta-requests/{rid}/review",
                json={"decision": "maybe", "note": "no"},
                headers=idem(),
            )
        ).status_code == 422
        assert (
            await http.post(
                f"/api/v1/admin/beta-requests/{uuid4()}/review", json=payload, headers=idem()
            )
        ).status_code == 404

        exported = await http.get(f"/api/v1/admin/beta-requests/{rid}/export")
        assert (
            exported.status_code == 200
            and exported.json()["review_note"] == "good fit for the beta"
        )

        erase_key = idem()
        erase = {"reason": "data subject request"}
        r = await http.post(
            f"/api/v1/admin/beta-requests/{rid}/erase", json=erase, headers=erase_key
        )
        assert r.json()["applied"] is True
        r = await http.post(
            f"/api/v1/admin/beta-requests/{rid}/erase", json=erase, headers=erase_key
        )
        assert r.json() == {"applied": False, "idempotent_replay": True}
        assert (
            await http.post(f"/api/v1/admin/beta-requests/{rid}/erase", json=erase, headers=idem())
        ).status_code == 404
    assert await request_status(env, body["email"]) is None
    actions = {
        row[0]
        for row in (
            await _rows(
                env, "SELECT action FROM platform_audit_events WHERE resource_id = :r", {"r": rid}
            )
        )
    }
    assert {"beta_request.approved", "beta_request.export", "beta_request.erase"} <= actions


async def _rows(env: Env, sql: str, params: dict | None = None):
    async with env.admin.connect() as c:
        return (await c.execute(text(sql), params or {})).all()


# --- feedback --------------------------------------------------------------------------------


def report(**overrides) -> dict:
    return {
        "type": "bug",
        "message": "The calendar page shows the wrong week",
        "page_url": "/calendar",
        "severity": "medium",
        **overrides,
    }


async def test_feedback_submit_visibility_and_workflow(env: Env) -> None:
    async with client() as http:
        base = f"/api/v1/tenants/{env.tenant_a}/feedback"
        env.as_user("viewer_a")  # any member may send feedback
        key = idem()
        r = await http.post(base, json=report(), headers=key)
        assert r.status_code == 201, r.text
        mine = r.json()
        assert mine["status"] == "new" and mine["type"] == "bug"
        replay = await http.post(base, json=report(), headers=key)
        assert replay.status_code == 200 and replay.json()["id"] == mine["id"]
        conflict = await http.post(base, json=report(message="different"), headers=key)
        assert conflict.status_code == 409
        for bad in (
            report(type="rant"),
            report(message=""),
            report(page_url="javascript:x"),
            report(severity="meh"),
        ):
            assert (await http.post(base, json=bad, headers=idem())).status_code == 422

        env.as_user("owner_a")
        await http.post(
            base,
            json=report(type="feature_request", severity=None, message="Dark mode please"),
            headers=idem(),
        )
        assert len((await http.get(base)).json()) == 2  # owners see everything
        env.as_user("viewer_a")
        own = (await http.get(base)).json()
        assert [i["id"] for i in own] == [mine["id"]]  # a viewer sees only their own
        denied = await http.post(
            f"{base}/{mine['id']}/status", json={"status": "triaged"}, headers=idem()
        )
        assert denied.status_code == 403

        env.as_user("owner_a")
        change = f"{base}/{mine['id']}/status"
        r = await http.post(change, json={"status": "resolved"}, headers=idem())
        assert r.status_code == 200 and r.json()["status"] == "resolved"
        assert (
            await http.post(change, json={"status": "resolved"}, headers=idem())
        ).status_code == 200  # replay
        r = await http.post(change, json={"status": "triaged"}, headers=idem())  # reopen
        assert r.json()["status"] == "triaged"
        assert (await http.post(change, json={"status": "new"}, headers=idem())).status_code == 422
        assert (await http.get(base, params={"status": "triaged"})).json()[0]["id"] == mine["id"]
    actions = {
        row[0]
        for row in await _rows(
            env, "SELECT action FROM audit_events WHERE tenant_id = :t", {"t": env.tenant_a}
        )
    }
    assert {"feedback.submitted", "feedback.resolved", "feedback.triaged"} <= actions


async def test_feedback_cross_tenant_denial(env: Env) -> None:
    async with client() as http:
        env.as_user("owner_a")
        created = (
            await http.post(
                f"/api/v1/tenants/{env.tenant_a}/feedback", json=report(), headers=idem()
            )
        ).json()
        env.as_user("owner_b")
        # tenant B's owner cannot use tenant A's path at all ...
        assert (await http.get(f"/api/v1/tenants/{env.tenant_a}/feedback")).status_code == 403
        assert (
            await http.post(
                f"/api/v1/tenants/{env.tenant_a}/feedback", json=report(), headers=idem()
            )
        ).status_code == 403
        assert (
            await http.post(
                f"/api/v1/tenants/{env.tenant_a}/feedback/{created['id']}/status",
                json={"status": "triaged"},
                headers=idem(),
            )
        ).status_code == 403
        # ... and cannot reach A's row through their own tenant either.
        assert (await http.get(f"/api/v1/tenants/{env.tenant_b}/feedback")).json() == []
        r = await http.post(
            f"/api/v1/tenants/{env.tenant_b}/feedback/{created['id']}/status",
            json={"status": "triaged"},
            headers=idem(),
        )
        assert r.status_code == 404
    async with env.sessions() as session:  # RLS itself, below the API
        async with tenant_transaction(session, env.tenant_b, env.workspace_b):
            rows = (await session.execute(text("SELECT id FROM feedback_reports"))).all()
            assert rows == []
            with pytest.raises(DBAPIError):
                await session.execute(
                    text(
                        "INSERT INTO feedback_reports (id, tenant_id, workspace_id, kind, message, idempotency_key) "
                        "VALUES (gen_random_uuid(), :t, :w, 'bug', 'x', 'k')"
                    ),
                    {"t": env.tenant_a, "w": env.workspace_a},
                )


async def test_feedback_per_user_hourly_limit(env: Env) -> None:
    env.overrides["feedback_max_per_user_per_hour"] = 2
    async with client() as http:
        env.as_user("viewer_a")
        codes = [
            (
                await http.post(
                    f"/api/v1/tenants/{env.tenant_a}/feedback", json=report(), headers=idem()
                )
            ).status_code
            for _ in range(3)
        ]
    assert codes == [201, 201, 429]


async def test_platform_admin_sees_metadata_and_content_needs_support_grant(env: Env) -> None:
    async with client() as http:
        env.as_user("viewer_a")
        created = (
            await http.post(
                f"/api/v1/tenants/{env.tenant_a}/feedback",
                json=report(message="secret customer detail"),
                headers=idem(),
            )
        ).json()
        fid = created["id"]

        env.as_user("owner_a")  # a tenant owner is not a platform admin
        assert (await http.get("/api/v1/admin/feedback")).status_code == 403

        env.as_user("readonly")
        meta = (
            await http.get("/api/v1/admin/feedback", params={"tenant_id": str(env.tenant_a)})
        ).json()
        row = next(i for i in meta["items"] if i["id"] == fid)
        assert row["tenant_name"] == "Beta A" and row["message_length"] == len(
            "secret customer detail"
        )
        assert "message" not in row and "page_url" not in row
        assert (
            await http.get(f"/api/v1/admin/tenants/{env.tenant_a}/feedback/{fid}")
        ).status_code == 403
        status_body = {"status": "triaged", "reason": "looking into it"}
        assert (
            await http.post(
                f"/api/v1/admin/feedback/{fid}/status", json=status_body, headers=idem()
            )
        ).status_code == 403

        env.as_user("support")
        no_grant = await http.get(f"/api/v1/admin/tenants/{env.tenant_a}/feedback/{fid}")
        assert (
            no_grant.status_code == 403
            and no_grant.json()["detail"]["code"] == "support_access_required"
        )
        # a pending (unapproved) request still grants nothing
        requested = await http.post(
            f"/api/v1/admin/tenants/{env.tenant_a}/support-access",
            json={"reason": "debug feedback", "duration_minutes": 30},
            headers=idem(),
        )
        assert requested.status_code in (200, 201), requested.text
        still = await http.get(f"/api/v1/admin/tenants/{env.tenant_a}/feedback/{fid}")
        assert still.status_code == 403
        async with env.admin.begin() as c:
            await c.execute(
                text(
                    "UPDATE support_access_grants SET status = 'approved', approved_by = :o, "
                    "approved_at = now(), expires_at = now() + interval '30 minutes' "
                    "WHERE tenant_id = :t AND requested_by = :u"
                ),
                {"o": env.users["owner_a"], "t": env.tenant_a, "u": env.users["support"]},
            )
        granted = await http.get(f"/api/v1/admin/tenants/{env.tenant_a}/feedback/{fid}")
        assert granted.status_code == 200 and granted.json()["message"] == "secret customer detail"
        # the grant is per tenant: tenant B stays closed
        assert (
            await http.get(f"/api/v1/admin/tenants/{env.tenant_b}/feedback/{fid}")
        ).status_code in (403, 404)

        key = idem()
        r = await http.post(f"/api/v1/admin/feedback/{fid}/status", json=status_body, headers=key)
        assert r.json() == {"applied": True, "idempotent_replay": False}
        r = await http.post(f"/api/v1/admin/feedback/{fid}/status", json=status_body, headers=key)
        assert r.json() == {"applied": False, "idempotent_replay": True}
        assert (
            await http.post(
                f"/api/v1/admin/feedback/{uuid4()}/status", json=status_body, headers=idem()
            )
        ).status_code == 404
        env.as_user("owner_a")
        assert (await http.get(f"/api/v1/tenants/{env.tenant_a}/feedback")).json()[0][
            "status"
        ] == "triaged"
    actions = {
        row[0]
        for row in await _rows(
            env,
            "SELECT action FROM platform_audit_events WHERE target_tenant_id = :t",
            {"t": env.tenant_a},
        )
    }
    assert {"feedback.content_read", "feedback.triaged"} <= actions


async def test_feedback_is_exported_and_removed_with_the_organization(env: Env) -> None:
    async with client() as http:
        env.as_user("owner_a")
        await http.post(
            f"/api/v1/tenants/{env.tenant_a}/feedback",
            json=report(message="export me"),
            headers=idem(),
        )
    async with env.sessions() as session:
        bundle = await lifecycle.export_tenant(session, env.identities["owner_a"], env.tenant_a)
    assert [r["message"] for r in bundle["feedback_reports"]] == ["export me"]
    async with env.admin.begin() as c:
        await c.execute(text("DELETE FROM organizations WHERE id = :t"), {"t": env.tenant_a})
    assert (
        await scalar(
            env, "SELECT count(*) FROM feedback_reports WHERE tenant_id = :t", {"t": env.tenant_a}
        )
        == 0
    )
