"""Operator CLI. Run as ``python -m app.cli bootstrap-plan``.

The CLI needs a privileged database role (the migration/admin URL), never the runtime role.
"""

import argparse
import asyncio
import json
import os
import sys
from uuid import uuid4

from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine

from app.core.config import get_settings

COMMUNITY_PLAN_CODE = "community"
GIBIBYTE = 1024**3

# key -> (unit, description, finite limit)
COMMUNITY_ENTITLEMENTS: dict[str, tuple[str, str, int]] = {
    "products.count": ("product", "Registered products", 25),
    "workspaces.count": ("workspace", "Workspaces per organization", 5),
    "members.count": ("member", "Members per organization", 25),
    "ai.requests.monthly": ("request", "AI requests per billing period", 1000),
    "content.generations.monthly": (
        "generation",
        "Content generation runs per billing period",
        200,
    ),
    "storage.bytes": ("byte", "Object storage capacity", GIBIBYTE),
    "analytics.events.monthly": ("event", "Analytics events per billing period", 100000),
    "emails.monthly": ("email", "Emails sent per billing period", 5000),
    "knowledge.sources.count": ("source", "Knowledge sources per billing period", 50),
    "publications.monthly": ("publication", "Publications per billing period", 300),
    "campaigns.active": ("campaign", "Concurrently active campaigns", 5),
    "research.runs.monthly": ("run", "Research runs per billing period", 30),
}


async def bootstrap_plan(database_url: str, code: str = COMMUNITY_PLAN_CODE) -> bool:
    """Idempotently seed the community plan; returns True when anything was created."""
    engine = create_async_engine(database_url)
    created = False
    try:
        async with engine.begin() as connection:
            for key, (unit, description, _) in COMMUNITY_ENTITLEMENTS.items():
                result = await connection.execute(
                    text(
                        "INSERT INTO entitlement_definitions (key, unit, description) "
                        "VALUES (:key, :unit, :description) ON CONFLICT (key) DO NOTHING"
                    ),
                    {"key": key, "unit": unit, "description": description},
                )
                created = created or result.rowcount > 0
            plan_id = uuid4()
            plan = await connection.execute(
                text(
                    "INSERT INTO plans (id, code, name) VALUES (:id, :code, 'Community') "
                    "ON CONFLICT (code) DO NOTHING RETURNING id"
                ),
                {"id": plan_id, "code": code},
            )
            created = created or plan.rowcount > 0
            plan_id = (
                await connection.execute(
                    text("SELECT id FROM plans WHERE code = :code"), {"code": code}
                )
            ).scalar_one()
            version = await connection.execute(
                text(
                    "INSERT INTO plan_versions (id, plan_id, version, status) "
                    "VALUES (:id, :plan_id, 1, 'active') "
                    "ON CONFLICT (plan_id, version) DO NOTHING RETURNING id"
                ),
                {"id": uuid4(), "plan_id": plan_id},
            )
            created = created or version.rowcount > 0
            version_id = (
                await connection.execute(
                    text("SELECT id FROM plan_versions WHERE plan_id = :plan_id AND version = 1"),
                    {"plan_id": plan_id},
                )
            ).scalar_one()
            for key, (_, _, limit) in COMMUNITY_ENTITLEMENTS.items():
                result = await connection.execute(
                    text(
                        "INSERT INTO plan_entitlements (plan_version_id, entitlement_key, "
                        "enabled, limit_mode, limit_value) VALUES (:version_id, :key, true, "
                        "'finite', :limit) ON CONFLICT (plan_version_id, entitlement_key) "
                        "DO NOTHING"
                    ),
                    {"version_id": version_id, "key": key, "limit": limit},
                )
                created = created or result.rowcount > 0
    finally:
        await engine.dispose()
    return created


PLATFORM_ROLES = ("super_admin", "support", "readonly")


async def _cli_audit(connection, action: str, user_id, role: str) -> None:
    await connection.execute(
        text(
            "INSERT INTO platform_audit_events (id, actor_user_id, actor_role, action, "
            "resource_type, resource_id, detail, idempotency_key) VALUES (:id, NULL, 'operator', "
            ":action, 'platform_admin', :resource, CAST(:detail AS jsonb), :key)"
        ),
        {
            "id": uuid4(),
            "action": action,
            "resource": str(user_id),
            "detail": json.dumps({"role": role}),
            "key": str(uuid4()),
        },
    )


async def grant_platform_admin(database_url: str, email: str, role: str) -> bool:
    """Grant or change a platform role for an existing user; returns True when changed."""
    engine = create_async_engine(database_url)
    try:
        async with engine.begin() as connection:
            user = (
                await connection.execute(
                    text("SELECT id FROM platform_users WHERE email_normalized = :email"),
                    {"email": email.strip().lower()},
                )
            ).scalar_one_or_none()
            if user is None:
                raise SystemExit("no such user; the person must sign in once first")
            result = await connection.execute(
                text(
                    "INSERT INTO platform_admins (id, user_id, role) VALUES (:id, :user, :role) "
                    "ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role, updated_at = now() "
                    "WHERE platform_admins.role <> EXCLUDED.role"
                ),
                {"id": uuid4(), "user": user, "role": role},
            )
            changed = result.rowcount > 0
            if changed:
                await _cli_audit(connection, "platform_admin.grant", user, role)
    finally:
        await engine.dispose()
    return changed


async def revoke_platform_admin(database_url: str, email: str) -> bool:
    engine = create_async_engine(database_url)
    try:
        async with engine.begin() as connection:
            row = (
                await connection.execute(
                    text(
                        "DELETE FROM platform_admins WHERE user_id = (SELECT id FROM "
                        "platform_users WHERE email_normalized = :email) RETURNING user_id"
                    ),
                    {"email": email.strip().lower()},
                )
            ).one_or_none()
            if row is not None:
                await _cli_audit(connection, "platform_admin.revoke", row.user_id, "none")
    finally:
        await engine.dispose()
    return row is not None


async def set_billing_price(
    database_url: str, plan_code: str, provider: str, price_id: str, interval: str
) -> None:
    """Map the active version of a plan to a provider price id (platform-scoped catalog)."""
    engine = create_async_engine(database_url)
    try:
        async with engine.begin() as connection:
            version = (
                await connection.execute(
                    text(
                        "SELECT pv.id FROM plans p JOIN plan_versions pv ON pv.plan_id = p.id "
                        "WHERE p.code = :code AND pv.status = 'active' "
                        "ORDER BY pv.version DESC LIMIT 1"
                    ),
                    {"code": plan_code},
                )
            ).scalar_one_or_none()
            if version is None:
                raise SystemExit("no active version for that plan code")
            await connection.execute(
                text(
                    "INSERT INTO billing_prices (id, plan_version_id, provider, provider_price_id, "
                    "billing_interval) VALUES (:id, :version, :provider, :price, :interval) "
                    "ON CONFLICT (plan_version_id, provider, billing_interval) DO UPDATE SET "
                    "provider_price_id = EXCLUDED.provider_price_id, active = true, "
                    "updated_at = now()"
                ),
                {
                    "id": uuid4(),
                    "version": version,
                    "provider": provider,
                    "price": price_id,
                    "interval": interval,
                },
            )
    finally:
        await engine.dispose()


async def rotate_secrets(database_url: str) -> int:
    """Re-wrap data keys under the active master key using the privileged database role."""
    from sqlalchemy.ext.asyncio import AsyncSession

    from app.core.secrets import SecretStore, rewrap_all, wrapper_from_settings

    store = SecretStore(wrapper_from_settings())
    engine = create_async_engine(database_url)
    try:
        async with AsyncSession(engine) as session, session.begin():
            return await rewrap_all(session, store, store.wrapper.active_key_id)
    finally:
        await engine.dispose()


async def provision_local_brain(database_url: str) -> dict[str, int]:
    """Give every organization without an AI provider the bundled local brain (idempotent)."""
    from sqlalchemy.ext.asyncio import async_sessionmaker

    from app.gateway.bundled import provision_awaiting
    from app.knowledge.embedding import gateway_runtime

    settings = get_settings()
    engine = create_async_engine(database_url)
    try:
        async with gateway_runtime(settings) as runtime:
            counts = await provision_awaiting(
                async_sessionmaker(engine, expire_on_commit=False), settings, runtime
            )
    finally:
        await engine.dispose()
    return dict(counts)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m app.cli")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("bootstrap-plan", help="Seed the default 'community' plan (idempotent).")
    commands.add_parser(
        "rotate-secrets", help="Re-wrap all stored secrets under AURA_SECRETS_ACTIVE_KEY_ID."
    )
    admin = commands.add_parser("platform-admin", help="Manage platform administrators.")
    admin_commands = admin.add_subparsers(dest="action", required=True)
    grant = admin_commands.add_parser("grant", help="Grant or change a platform role.")
    grant.add_argument("email")
    grant.add_argument("--role", choices=PLATFORM_ROLES, default="readonly")
    revoke = admin_commands.add_parser("revoke", help="Remove a platform role.")
    revoke.add_argument("email")
    price = commands.add_parser("billing-price", help="Map a plan's active version to a price id.")
    price.add_argument("plan_code")
    price.add_argument("price_id")
    price.add_argument("--provider", choices=("stripe", "paddle"), default="stripe")
    price.add_argument("--interval", choices=("month", "year"), default="month")
    commands.add_parser(
        "provision-local-brain",
        help="Add the bundled local AI provider to organizations that have none (idempotent).",
    )
    args = parser.parse_args(argv)
    url = os.getenv("AURA_MIGRATION_DATABASE_URL") or get_settings().database_url
    if args.command == "platform-admin":
        if args.action == "grant":
            changed = asyncio.run(grant_platform_admin(url, args.email, args.role))
            sys.stdout.write("platform role set\n" if changed else "no change\n")
        else:
            removed = asyncio.run(revoke_platform_admin(url, args.email))
            sys.stdout.write("platform role removed\n" if removed else "no platform role found\n")
        return 0
    if args.command == "billing-price":
        asyncio.run(
            set_billing_price(url, args.plan_code, args.provider, args.price_id, args.interval)
        )
        sys.stdout.write("billing price mapped\n")
        return 0
    if args.command == "provision-local-brain":
        counts = asyncio.run(provision_local_brain(url))
        summary = ", ".join(f"{key}={value}" for key, value in sorted(counts.items()))
        sys.stdout.write(f"local brain: {summary or 'nothing to do'}\n")
        return 0
    if args.command == "rotate-secrets":
        count = asyncio.run(rotate_secrets(url))
        sys.stdout.write(f"re-wrapped {count} secret(s)\n")
        return 0
    created = asyncio.run(bootstrap_plan(url))
    sys.stdout.write("community plan created\n" if created else "community plan already present\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
