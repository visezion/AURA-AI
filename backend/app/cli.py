"""Operator CLI. Run as ``python -m app.cli bootstrap-plan``.

The CLI needs a privileged database role (the migration/admin URL), never the runtime role.
"""

import argparse
import asyncio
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
    "knowledge.sources.count": ("source", "Knowledge sources per billing period", 50),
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


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m app.cli")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("bootstrap-plan", help="Seed the default 'community' plan (idempotent).")
    parser.parse_args(argv)
    url = os.getenv("AURA_MIGRATION_DATABASE_URL") or get_settings().database_url
    created = asyncio.run(bootstrap_plan(url))
    sys.stdout.write("community plan created\n" if created else "community plan already present\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
