"""Seed one organization, workspace and entitlement plan for the browser e2e proof.

Run after `alembic upgrade head`, with AURA_E2E_ADMIN_DATABASE_URL pointing at the migration
(owner) role. It never creates the platform user or membership: the first successful OIDC
login provisions the user, and the test then attaches the owner membership.

Credentials here are inert CI-only values for a disposable database.
"""

import asyncio
import json
import os
import sys
from pathlib import Path
from uuid import uuid4

from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine

APP_ROLE = "aura_e2e_app"
APP_ROLE_PASSWORD = "aura-e2e-app"  # noqa: S105 - disposable CI database only


async def seed(admin_url: str) -> dict[str, str]:
    tenant_id, workspace_id = uuid4(), uuid4()
    plan_id, plan_version_id = uuid4(), uuid4()
    engine = create_async_engine(admin_url)
    async with engine.begin() as connection:
        await connection.execute(
            text(
                f"""
                DO $$
                BEGIN
                    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '{APP_ROLE}') THEN
                        CREATE ROLE {APP_ROLE} LOGIN PASSWORD '{APP_ROLE_PASSWORD}' NOSUPERUSER
                            NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
                    END IF;
                END
                $$
                """  # noqa: S608
            )
        )
        await connection.execute(text(f"GRANT aura_runtime TO {APP_ROLE}"))  # noqa: S608
        await connection.execute(
            text("INSERT INTO organizations (id, slug, name) VALUES (:id, 'e2e-org', 'E2E Org')"),
            {"id": tenant_id},
        )
        await connection.execute(
            text(
                "INSERT INTO workspaces (id, tenant_id, slug, name) "
                "VALUES (:id, :tenant_id, 'main', 'E2E Main')"
            ),
            {"id": workspace_id, "tenant_id": tenant_id},
        )
        await connection.execute(
            text("INSERT INTO plans (id, code, name) VALUES (:id, 'e2e', 'E2E Plan')"),
            {"id": plan_id},
        )
        await connection.execute(
            text(
                "INSERT INTO plan_versions (id, plan_id, version, status) "
                "VALUES (:id, :plan_id, 1, 'active')"
            ),
            {"id": plan_version_id, "plan_id": plan_id},
        )
        await connection.execute(
            text(
                "INSERT INTO entitlement_definitions (key, unit, description) "
                "VALUES ('products.count', 'product', 'Registered products') "
                "ON CONFLICT (key) DO NOTHING"
            )
        )
        await connection.execute(
            text(
                "INSERT INTO plan_entitlements "
                "(plan_version_id, entitlement_key, enabled, limit_mode, limit_value) "
                "VALUES (:plan_version_id, 'products.count', true, 'finite', 5)"
            ),
            {"plan_version_id": plan_version_id},
        )
        await connection.execute(
            text(
                "INSERT INTO subscriptions (id, tenant_id, plan_version_id, status, "
                "current_period_start, current_period_end) VALUES (:id, :tenant_id, "
                ":plan_version_id, 'active', now() - interval '1 day', now() + interval '30 days')"
            ),
            {"id": uuid4(), "tenant_id": tenant_id, "plan_version_id": plan_version_id},
        )
    await engine.dispose()
    return {"tenant_id": str(tenant_id), "workspace_id": str(workspace_id)}


def main() -> int:
    admin_url = os.environ["AURA_E2E_ADMIN_DATABASE_URL"]
    target = Path(os.environ.get("AURA_E2E_SEED_FILE", "e2e-seed.json"))
    ids = asyncio.run(seed(admin_url))
    target.write_text(json.dumps(ids), encoding="utf-8")
    print(f"seeded e2e tenant; ids written to {target}")  # noqa: T201
    return 0


if __name__ == "__main__":
    sys.exit(main())
