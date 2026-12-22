"""Create versioned entitlements, reservations and the usage ledger."""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "20261222_0004"
down_revision: str | None = "20261222_0003"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TENANT_EXPRESSION = "NULLIF(current_setting('aura.tenant_id', true), '')::uuid"


def _enable_rls(table: str) -> None:
    predicate = f"tenant_id = {TENANT_EXPRESSION}"
    op.execute(f'ALTER TABLE "{table}" ENABLE ROW LEVEL SECURITY')
    op.execute(f'ALTER TABLE "{table}" FORCE ROW LEVEL SECURITY')
    op.execute(
        f'CREATE POLICY "{table}_tenant_isolation" ON "{table}" '
        f"FOR ALL TO aura_runtime USING ({predicate}) WITH CHECK ({predicate})"
    )


def upgrade() -> None:
    bind = op.get_bind()
    plan_version_status = postgresql.ENUM(
        "draft", "active", "retired", name="plan_version_status", create_type=False
    )
    subscription_status = postgresql.ENUM(
        "trial",
        "active",
        "grace",
        "suspended",
        "canceled",
        "expired",
        name="subscription_status",
        create_type=False,
    )
    limit_mode = postgresql.ENUM("finite", "unlimited", name="limit_mode", create_type=False)
    reservation_status = postgresql.ENUM(
        "active",
        "committed",
        "released",
        "expired",
        name="reservation_status",
        create_type=False,
    )
    for enum in (plan_version_status, subscription_status, limit_mode, reservation_status):
        enum.create(bind, checkfirst=True)

    op.create_table(
        "plans",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("code", sa.String(80), nullable=False),
        sa.Column("name", sa.String(160), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.PrimaryKeyConstraint("id", name="pk_plans"),
        sa.UniqueConstraint("code", name="uq_plans_code"),
    )
    op.create_table(
        "plan_versions",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("plan_id", sa.Uuid(), nullable=False),
        sa.Column("version", sa.BigInteger(), nullable=False),
        sa.Column("status", plan_version_status, nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.ForeignKeyConstraint(["plan_id"], ["plans.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id", name="pk_plan_versions"),
        sa.UniqueConstraint("plan_id", "version", name="uq_plan_versions_plan_version"),
    )
    op.create_table(
        "entitlement_definitions",
        sa.Column("key", sa.String(120), nullable=False),
        sa.Column("unit", sa.String(80), nullable=False),
        sa.Column("description", sa.String(500), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.PrimaryKeyConstraint("key", name="pk_entitlement_definitions"),
    )
    op.create_table(
        "plan_entitlements",
        sa.Column("plan_version_id", sa.Uuid(), nullable=False),
        sa.Column("entitlement_key", sa.String(120), nullable=False),
        sa.Column("enabled", sa.Boolean(), nullable=False),
        sa.Column("limit_mode", limit_mode, nullable=False),
        sa.Column("limit_value", sa.BigInteger()),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint(
            "(limit_mode = 'finite' AND limit_value IS NOT NULL AND limit_value >= 0) "
            "OR (limit_mode = 'unlimited' AND limit_value IS NULL)",
            name="ck_plan_entitlements_valid_limit",
        ),
        sa.ForeignKeyConstraint(["plan_version_id"], ["plan_versions.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(
            ["entitlement_key"], ["entitlement_definitions.key"], ondelete="RESTRICT"
        ),
        sa.PrimaryKeyConstraint("plan_version_id", "entitlement_key", name="pk_plan_entitlements"),
    )
    op.create_table(
        "subscriptions",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("plan_version_id", sa.Uuid(), nullable=False),
        sa.Column("status", subscription_status, nullable=False),
        sa.Column("current_period_start", sa.DateTime(timezone=True), nullable=False),
        sa.Column("current_period_end", sa.DateTime(timezone=True), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint(
            "current_period_end > current_period_start", name="ck_subscriptions_valid_period"
        ),
        sa.ForeignKeyConstraint(["tenant_id"], ["organizations.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["plan_version_id"], ["plan_versions.id"], ondelete="RESTRICT"),
        sa.PrimaryKeyConstraint("id", name="pk_subscriptions"),
        sa.UniqueConstraint("tenant_id", name="uq_subscriptions_tenant_id"),
    )
    op.create_index("ix_subscriptions_tenant_status", "subscriptions", ["tenant_id", "status"])
    op.create_table(
        "entitlement_overrides",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("entitlement_key", sa.String(120), nullable=False),
        sa.Column("enabled_override", sa.Boolean()),
        sa.Column("limit_mode", limit_mode),
        sa.Column("limit_value", sa.BigInteger()),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint(
            "limit_mode IS NULL OR "
            "(limit_mode = 'finite' AND limit_value IS NOT NULL AND limit_value >= 0) OR "
            "(limit_mode = 'unlimited' AND limit_value IS NULL)",
            name="ck_entitlement_overrides_valid_limit",
        ),
        sa.ForeignKeyConstraint(["tenant_id"], ["organizations.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(
            ["entitlement_key"], ["entitlement_definitions.key"], ondelete="RESTRICT"
        ),
        sa.PrimaryKeyConstraint("id", name="pk_entitlement_overrides"),
        sa.UniqueConstraint(
            "tenant_id", "entitlement_key", name="uq_entitlement_overrides_tenant_key"
        ),
    )
    for table in ("usage_events", "quota_reservations"):
        is_reservation = table == "quota_reservations"
        columns = [
            sa.Column("id", sa.Uuid(), nullable=False),
            sa.Column("tenant_id", sa.Uuid(), nullable=False),
            sa.Column("workspace_id", sa.Uuid(), nullable=False),
            sa.Column("entitlement_key", sa.String(120), nullable=False),
            sa.Column("quantity", sa.BigInteger(), nullable=False),
            sa.Column("idempotency_key", sa.String(160), nullable=False),
        ]
        if is_reservation:
            columns.extend(
                [
                    sa.Column("status", reservation_status, nullable=False),
                    sa.Column("period_start", sa.DateTime(timezone=True), nullable=False),
                    sa.Column("period_end", sa.DateTime(timezone=True), nullable=False),
                    sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
                ]
            )
        else:
            columns.append(sa.Column("occurred_at", sa.DateTime(timezone=True), nullable=False))
        columns.extend(
            [
                sa.Column(
                    "created_at",
                    sa.DateTime(timezone=True),
                    server_default=sa.func.now(),
                    nullable=False,
                ),
                sa.Column(
                    "updated_at",
                    sa.DateTime(timezone=True),
                    server_default=sa.func.now(),
                    nullable=False,
                ),
                sa.CheckConstraint("quantity > 0", name=f"ck_{table}_positive_quantity"),
                sa.ForeignKeyConstraint(
                    ["tenant_id", "workspace_id"],
                    ["workspaces.tenant_id", "workspaces.id"],
                    ondelete="CASCADE",
                ),
                sa.ForeignKeyConstraint(
                    ["entitlement_key"], ["entitlement_definitions.key"], ondelete="RESTRICT"
                ),
                sa.PrimaryKeyConstraint("id", name=f"pk_{table}"),
                sa.UniqueConstraint(
                    "tenant_id",
                    "entitlement_key",
                    "idempotency_key",
                    name=f"uq_{table}_tenant_entitlement_idempotency",
                ),
            ]
        )
        if is_reservation:
            columns.append(
                sa.CheckConstraint(
                    "period_end > period_start", name="ck_quota_reservations_valid_period"
                )
            )
        op.create_table(table, *columns)
    op.create_index("ix_usage_events_tenant_period", "usage_events", ["tenant_id", "occurred_at"])
    op.create_index(
        "ix_quota_reservations_tenant_period_status",
        "quota_reservations",
        ["tenant_id", "period_start", "status"],
    )

    op.execute(
        "GRANT SELECT ON plans, plan_versions, entitlement_definitions, plan_entitlements "
        "TO aura_runtime"
    )
    op.execute(
        "GRANT SELECT, INSERT, UPDATE, DELETE ON subscriptions, entitlement_overrides, "
        "usage_events, quota_reservations TO aura_runtime"
    )
    for table in ("subscriptions", "entitlement_overrides", "usage_events", "quota_reservations"):
        _enable_rls(table)


def downgrade() -> None:
    for table in ("quota_reservations", "usage_events", "entitlement_overrides", "subscriptions"):
        op.execute(f'DROP POLICY IF EXISTS "{table}_tenant_isolation" ON "{table}"')
    op.drop_index("ix_quota_reservations_tenant_period_status", table_name="quota_reservations")
    op.drop_table("quota_reservations")
    op.drop_index("ix_usage_events_tenant_period", table_name="usage_events")
    op.drop_table("usage_events")
    op.drop_table("entitlement_overrides")
    op.drop_index("ix_subscriptions_tenant_status", table_name="subscriptions")
    op.drop_table("subscriptions")
    op.drop_table("plan_entitlements")
    op.drop_table("entitlement_definitions")
    op.drop_table("plan_versions")
    op.drop_table("plans")
    for name in ("reservation_status", "limit_mode", "subscription_status", "plan_version_status"):
        postgresql.ENUM(name=name).drop(op.get_bind(), checkfirst=True)
