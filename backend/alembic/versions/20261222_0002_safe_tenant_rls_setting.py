"""Treat an unset tenant context as no visible rows in RLS policies."""

from collections.abc import Sequence

from alembic import op

revision: str = "20261222_0002"
down_revision: str | None = "20261222_0001"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

SAFE_TENANT_EXPRESSION = "NULLIF(current_setting('aura.tenant_id', true), '')::uuid"
LEGACY_TENANT_EXPRESSION = "current_setting('aura.tenant_id', true)::uuid"

TENANT_COLUMNS = {
    "organizations": "id",
    "workspaces": "tenant_id",
    "memberships": "tenant_id",
}


def _replace_policy(table: str, tenant_column: str, tenant_expression: str) -> None:
    predicate = f"{tenant_column} = {tenant_expression}"
    op.execute(f'DROP POLICY "{table}_tenant_isolation" ON "{table}"')
    op.execute(
        f'CREATE POLICY "{table}_tenant_isolation" ON "{table}" '
        f"FOR ALL TO aura_runtime USING ({predicate}) WITH CHECK ({predicate})"
    )


def upgrade() -> None:
    for table, tenant_column in TENANT_COLUMNS.items():
        _replace_policy(table, tenant_column, SAFE_TENANT_EXPRESSION)


def downgrade() -> None:
    for table, tenant_column in TENANT_COLUMNS.items():
        _replace_policy(table, tenant_column, LEGACY_TENANT_EXPRESSION)
