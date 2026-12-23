# ruff: noqa: S608 - interpolated SQL fragments are module constants, never user input
"""Billing adapters, subscription lifecycle and platform administration.

Platform-scoped tables (platform_admins, platform_audit_events, announcements, billing_prices)
carry no tenant data. The runtime role has no direct access to platform_admins or
platform_audit_events: they are reachable only through SECURITY DEFINER functions that re-check
the caller's platform role on every call and write the platform audit record in the same
transaction. Those functions expose operational metadata only, never tenant content.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "20261226_0018"
down_revision: str | None = "20261226_0016"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TENANT_EXPRESSION = "NULLIF(current_setting('aura.tenant_id', true), '')::uuid"
FUNCTION_HEADER = "LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp"


def _tenant_rls(table: str) -> None:
    op.execute(f'ALTER TABLE "{table}" ENABLE ROW LEVEL SECURITY')
    op.execute(f'ALTER TABLE "{table}" FORCE ROW LEVEL SECURITY')
    predicate = f"tenant_id = {TENANT_EXPRESSION}"
    op.execute(
        f'CREATE POLICY "{table}_tenant_isolation" ON "{table}" '
        f"FOR ALL TO aura_runtime USING ({predicate}) WITH CHECK ({predicate})"
    )


def _owner_policy(table: str, command: str) -> None:
    """Lets the SECURITY DEFINER functions (running as the table owner) pass FORCE RLS."""
    clause = "WITH CHECK (true)" if command == "INSERT" else "USING (true)"
    op.execute(
        f'CREATE POLICY "{table}_owner_{command.lower()}" ON "{table}" '
        f"FOR {command} TO CURRENT_USER {clause}"
    )


def _timestamps() -> list[sa.Column]:
    return [
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
    ]


def _function(signature: str, returns: str, body: str, *, stable: bool = False) -> None:
    volatility = "STABLE " if stable else ""
    op.execute(
        f"CREATE FUNCTION {signature} RETURNS {returns} {FUNCTION_HEADER} {volatility}AS $$\n"
        f"#variable_conflict use_column\n{body}\n$$"
    )
    name = signature.split("(", 1)[0]
    args = signature[signature.index("(") :].strip("()")
    types = ", ".join(part.strip().split(" ", 1)[1] for part in args.split(","))
    op.execute(f"REVOKE ALL ON FUNCTION {name}({types}) FROM PUBLIC")
    op.execute(f"GRANT EXECUTE ON FUNCTION {name}({types}) TO aura_runtime")


def upgrade() -> None:
    # --- tenant-owned billing tables ---------------------------------------------------
    op.create_table(
        "billing_customers",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("provider", sa.String(20), nullable=False),
        sa.Column("provider_customer_id", sa.String(120), nullable=False),
        sa.Column("provider_subscription_id", sa.String(120)),
        sa.Column("provider_state_at", sa.DateTime(timezone=True)),
        sa.Column("grace_until", sa.DateTime(timezone=True)),
        sa.Column("cancel_at_period_end", sa.Boolean(), server_default=sa.false(), nullable=False),
        *_timestamps(),
        sa.CheckConstraint(
            "provider IN ('stripe', 'paddle')", name="ck_billing_customers_provider"
        ),
        sa.ForeignKeyConstraint(["tenant_id"], ["organizations.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id", name="pk_billing_customers"),
        sa.UniqueConstraint("tenant_id", "id", name="uq_billing_customers_tenant_id"),
        sa.UniqueConstraint("tenant_id", "provider", name="uq_billing_customers_tenant_provider"),
        sa.UniqueConstraint(
            "provider", "provider_customer_id", name="uq_billing_customers_provider_customer"
        ),
    )
    op.create_table(
        "invoices",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("billing_customer_id", sa.Uuid(), nullable=False),
        sa.Column("provider", sa.String(20), nullable=False),
        sa.Column("provider_invoice_id", sa.String(120), nullable=False),
        sa.Column("amount_due", sa.BigInteger(), nullable=False),
        sa.Column("amount_paid", sa.BigInteger(), server_default="0", nullable=False),
        sa.Column("currency", sa.String(3), nullable=False),
        sa.Column("status", sa.String(20), nullable=False),
        sa.Column("hosted_invoice_url", sa.String(1000)),
        sa.Column("period_start", sa.DateTime(timezone=True)),
        sa.Column("period_end", sa.DateTime(timezone=True)),
        sa.Column("provider_created_at", sa.DateTime(timezone=True)),
        *_timestamps(),
        sa.CheckConstraint(
            "status IN ('draft', 'open', 'paid', 'payment_failed', 'uncollectible', 'void')",
            name="ck_invoices_status",
        ),
        sa.CheckConstraint("amount_due >= 0 AND amount_paid >= 0", name="ck_invoices_amounts"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "billing_customer_id"],
            ["billing_customers.tenant_id", "billing_customers.id"],
            name="fk_invoices_tenant_customer",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_invoices"),
        sa.UniqueConstraint(
            "tenant_id", "provider", "provider_invoice_id", name="uq_invoices_tenant_provider_id"
        ),
    )
    op.create_index("ix_invoices_tenant_created", "invoices", ["tenant_id", "created_at"])
    op.create_table(
        "billing_events",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("provider", sa.String(20), nullable=False),
        sa.Column("provider_event_id", sa.String(120), nullable=False),
        sa.Column("event_type", sa.String(120), nullable=False),
        sa.Column("provider_created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("status", sa.String(12), server_default="received", nullable=False),
        sa.Column("payload", postgresql.JSONB(), nullable=False),
        sa.Column("failure_code", sa.String(80)),
        sa.Column("processed_at", sa.DateTime(timezone=True)),
        *_timestamps(),
        sa.CheckConstraint(
            "status IN ('received', 'processed', 'failed', 'ignored')",
            name="ck_billing_events_status",
        ),
        sa.ForeignKeyConstraint(["tenant_id"], ["organizations.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id", name="pk_billing_events"),
        sa.UniqueConstraint(
            "provider", "provider_event_id", name="uq_billing_events_provider_event"
        ),
    )
    op.create_index("ix_billing_events_tenant_status", "billing_events", ["tenant_id", "status"])
    op.create_table(
        "subscription_events",
        sa.Column("id", sa.Uuid(), nullable=False),
        # Monotonic append order: created_at ties inside one transaction and ids are random.
        sa.Column("seq", sa.BigInteger(), sa.Identity(always=True), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("source", sa.String(160), nullable=False),
        sa.Column("from_status", sa.String(20)),
        sa.Column("to_status", sa.String(20), nullable=False),
        sa.Column("from_plan_version_id", sa.Uuid()),
        sa.Column("to_plan_version_id", sa.Uuid()),
        sa.Column("reason", sa.String(500)),
        sa.Column("actor_user_id", sa.Uuid()),
        sa.Column(
            "effective_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        *_timestamps(),
        sa.ForeignKeyConstraint(["tenant_id"], ["organizations.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["actor_user_id"], ["platform_users.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id", name="pk_subscription_events"),
    )
    op.create_index(
        "ix_subscription_events_tenant_effective",
        "subscription_events",
        ["tenant_id", "effective_at"],
    )
    op.create_table(
        "support_access_grants",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("requested_by", sa.Uuid(), nullable=False),
        sa.Column("reason", sa.String(500), nullable=False),
        sa.Column("duration_minutes", sa.Integer(), nullable=False),
        sa.Column("status", sa.String(10), server_default="pending", nullable=False),
        sa.Column("approved_by", sa.Uuid()),
        sa.Column("approved_at", sa.DateTime(timezone=True)),
        sa.Column("expires_at", sa.DateTime(timezone=True)),
        sa.Column("revoked_at", sa.DateTime(timezone=True)),
        *_timestamps(),
        sa.CheckConstraint(
            "status IN ('pending', 'approved', 'revoked', 'declined')",
            name="ck_support_access_grants_status",
        ),
        sa.CheckConstraint(
            "duration_minutes BETWEEN 5 AND 480", name="ck_support_access_grants_duration"
        ),
        sa.ForeignKeyConstraint(["tenant_id"], ["organizations.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["requested_by"], ["platform_users.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["approved_by"], ["platform_users.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id", name="pk_support_access_grants"),
    )
    op.create_index(
        "ix_support_access_grants_tenant_status", "support_access_grants", ["tenant_id", "status"]
    )

    # --- platform-scoped tables (no tenant data) ---------------------------------------
    op.create_table(
        "billing_prices",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("plan_version_id", sa.Uuid(), nullable=False),
        sa.Column("provider", sa.String(20), nullable=False),
        sa.Column("provider_price_id", sa.String(120), nullable=False),
        sa.Column("billing_interval", sa.String(10), server_default="month", nullable=False),
        sa.Column("currency", sa.String(3), server_default="usd", nullable=False),
        sa.Column("unit_amount", sa.BigInteger()),
        sa.Column("active", sa.Boolean(), server_default=sa.true(), nullable=False),
        *_timestamps(),
        sa.CheckConstraint("provider IN ('stripe', 'paddle')", name="ck_billing_prices_provider"),
        sa.CheckConstraint(
            "billing_interval IN ('month', 'year')", name="ck_billing_prices_interval"
        ),
        sa.ForeignKeyConstraint(["plan_version_id"], ["plan_versions.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id", name="pk_billing_prices"),
        sa.UniqueConstraint(
            "provider", "provider_price_id", name="uq_billing_prices_provider_price"
        ),
        sa.UniqueConstraint(
            "plan_version_id",
            "provider",
            "billing_interval",
            name="uq_billing_prices_plan_provider",
        ),
    )
    op.create_table(
        "platform_admins",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("role", sa.String(12), nullable=False),
        sa.Column("created_by", sa.Uuid()),
        *_timestamps(),
        sa.CheckConstraint(
            "role IN ('super_admin', 'support', 'readonly')", name="ck_platform_admins_role"
        ),
        sa.ForeignKeyConstraint(["user_id"], ["platform_users.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["created_by"], ["platform_users.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id", name="pk_platform_admins"),
        sa.UniqueConstraint("user_id", name="uq_platform_admins_user"),
    )
    op.create_table(
        "platform_audit_events",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("actor_user_id", sa.Uuid()),  # null: operator CLI
        sa.Column("actor_role", sa.String(12), nullable=False),
        sa.Column("action", sa.String(120), nullable=False),
        sa.Column("target_tenant_id", sa.Uuid()),
        sa.Column("resource_type", sa.String(80), nullable=False),
        sa.Column("resource_id", sa.String(120)),
        sa.Column("reason", sa.String(500)),
        sa.Column("detail", postgresql.JSONB(), server_default="{}", nullable=False),
        sa.Column("idempotency_key", sa.String(160), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.PrimaryKeyConstraint("id", name="pk_platform_audit_events"),
        sa.UniqueConstraint(
            "actor_user_id", "action", "idempotency_key", name="uq_platform_audit_events_idem"
        ),
    )
    op.create_index("ix_platform_audit_events_created", "platform_audit_events", ["created_at"])
    op.create_table(
        "announcements",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("title", sa.String(160), nullable=False),
        sa.Column("body", sa.String(2000), nullable=False),
        sa.Column("severity", sa.String(10), server_default="info", nullable=False),
        sa.Column(
            "starts_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column("ends_at", sa.DateTime(timezone=True)),
        sa.Column("created_by", sa.Uuid()),
        sa.Column("idempotency_key", sa.String(220), nullable=False),
        *_timestamps(),
        sa.CheckConstraint(
            "severity IN ('info', 'warning', 'critical')", name="ck_announcements_severity"
        ),
        sa.ForeignKeyConstraint(["created_by"], ["platform_users.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id", name="pk_announcements"),
        sa.UniqueConstraint("idempotency_key", name="uq_announcements_idempotency"),
    )

    # --- grants and RLS ----------------------------------------------------------------
    op.execute("GRANT SELECT, INSERT, UPDATE ON billing_customers, billing_events TO aura_runtime")
    op.execute("GRANT SELECT, INSERT, UPDATE ON invoices TO aura_runtime")
    op.execute("GRANT SELECT, INSERT ON subscription_events TO aura_runtime")
    op.execute("GRANT SELECT, INSERT, UPDATE ON support_access_grants TO aura_runtime")
    op.execute("GRANT SELECT ON billing_prices, announcements TO aura_runtime")
    # platform_admins and platform_audit_events: deliberately no runtime grant.
    for table in (
        "billing_customers",
        "invoices",
        "billing_events",
        "subscription_events",
        "support_access_grants",
    ):
        _tenant_rls(table)
    # Owner policies for the definer functions (operational metadata only; see module docstring).
    for table in (
        "organizations",
        "workspaces",
        "memberships",
        "subscriptions",
        "billing_customers",
    ):
        _owner_policy(table, "SELECT")
    for table in ("organizations", "workspaces", "subscriptions"):
        _owner_policy(table, "UPDATE")
    _owner_policy("subscription_events", "INSERT")

    _create_functions()


def _create_functions() -> None:
    op.execute(
        f"""
        CREATE FUNCTION _admin_assert(p_user uuid, p_min text) RETURNS text {FUNCTION_HEADER} AS $$
        DECLARE v_role text; v_rank integer; v_need integer;
        BEGIN
            SELECT a.role INTO v_role FROM platform_admins a
            JOIN platform_users u ON u.id = a.user_id
            WHERE a.user_id = p_user AND u.status = 'active';
            v_rank := CASE v_role WHEN 'super_admin' THEN 3 WHEN 'support' THEN 2
                WHEN 'readonly' THEN 1 ELSE 0 END;
            v_need := CASE p_min WHEN 'super_admin' THEN 3 WHEN 'support' THEN 2 ELSE 1 END;
            IF v_rank < v_need THEN
                RAISE EXCEPTION 'platform_admin_required' USING ERRCODE = '42501';
            END IF;
            RETURN v_role;
        END $$
        """
    )
    op.execute("REVOKE ALL ON FUNCTION _admin_assert(uuid, text) FROM PUBLIC")

    # Returns true when this is the first application of (actor, action, key); false on replay.
    op.execute(
        f"""
        CREATE FUNCTION _admin_audit(
            p_user uuid, p_role text, p_action text, p_tenant uuid, p_type text,
            p_resource text, p_reason text, p_detail jsonb, p_key text
        ) RETURNS boolean {FUNCTION_HEADER} AS $$
        DECLARE v_id uuid;
        BEGIN
            INSERT INTO platform_audit_events (id, actor_user_id, actor_role, action,
                target_tenant_id, resource_type, resource_id, reason, detail, idempotency_key)
            VALUES (gen_random_uuid(), p_user, p_role, p_action, p_tenant, p_type, p_resource,
                p_reason, COALESCE(p_detail, '{{}}'::jsonb), p_key)
            ON CONFLICT (actor_user_id, action, idempotency_key) DO NOTHING RETURNING id INTO v_id;
            RETURN v_id IS NOT NULL;
        END $$
        """
    )
    op.execute(
        "REVOKE ALL ON FUNCTION _admin_audit(uuid, text, text, uuid, text, text, text, jsonb, "
        "text) FROM PUBLIC"
    )

    _function(
        "platform_admin_role(p_issuer text, p_subject text)",
        "TABLE(user_id uuid, role text)",
        """BEGIN
            RETURN QUERY SELECT u.id, a.role::text FROM platform_users u
            JOIN platform_admins a ON a.user_id = u.id
            WHERE u.identity_issuer = p_issuer AND u.identity_subject = p_subject
              AND u.status = 'active';
        END""",
        stable=True,
    )
    _function(
        "admin_record_action(p_admin uuid, p_min_role text, p_action text, p_tenant uuid, "
        "p_type text, p_resource text, p_reason text, p_key text)",
        "boolean",
        """DECLARE v_role text;
        BEGIN
            v_role := _admin_assert(p_admin, p_min_role);
            RETURN _admin_audit(p_admin, v_role, p_action, p_tenant, p_type, p_resource,
                p_reason, NULL, p_key);
        END""",
    )
    _function(
        "admin_list_tenants(p_admin uuid, p_tenant uuid, p_query text, p_status text, "
        "p_limit integer, p_offset integer)",
        "TABLE(tenant_id uuid, slug text, name text, status text, plan_code text, "
        "subscription_status text, period_end timestamptz, workspace_count bigint, "
        "member_count bigint, created_at timestamptz, total_count bigint)",
        """BEGIN
            PERFORM _admin_assert(p_admin, 'readonly');
            RETURN QUERY
            WITH filtered AS (
                SELECT o.id, o.slug::text AS slug, o.name::text AS name,
                    o.status::text AS status, o.created_at
                FROM organizations o
                WHERE (p_tenant IS NULL OR o.id = p_tenant)
                  AND (p_status IS NULL OR o.status::text = p_status)
                  AND (p_query IS NULL OR o.name ILIKE p_query ESCAPE '\\'
                       OR o.slug ILIKE p_query ESCAPE '\\')
            )
            SELECT f.id, f.slug, f.name, f.status, p.code::text, s.status::text,
                s.current_period_end,
                (SELECT count(*) FROM workspaces w WHERE w.tenant_id = f.id),
                (SELECT count(DISTINCT m.user_id) FROM memberships m
                    WHERE m.tenant_id = f.id AND m.status::text = 'active'),
                f.created_at, (SELECT count(*) FROM filtered)
            FROM filtered f
            LEFT JOIN subscriptions s ON s.tenant_id = f.id
            LEFT JOIN plan_versions pv ON pv.id = s.plan_version_id
            LEFT JOIN plans p ON p.id = pv.plan_id
            ORDER BY f.created_at DESC, f.id
            LIMIT least(greatest(p_limit, 1), 200) OFFSET greatest(p_offset, 0);
        END""",
        stable=True,
    )
    _function(
        "admin_set_tenant_status(p_admin uuid, p_tenant uuid, p_status text, p_reason text, "
        "p_key text)",
        "TABLE(applied boolean)",
        """DECLARE v_role text; v_new boolean;
        BEGIN
            v_role := _admin_assert(p_admin, 'support');
            IF p_status NOT IN ('active', 'suspended') THEN
                RAISE EXCEPTION 'invalid_status' USING ERRCODE = '22023';
            END IF;
            PERFORM 1 FROM organizations WHERE id = p_tenant;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'tenant_not_found' USING ERRCODE = 'P0002';
            END IF;
            v_new := _admin_audit(p_admin, v_role,
                CASE p_status WHEN 'suspended' THEN 'tenant.suspend' ELSE 'tenant.reactivate' END,
                p_tenant, 'tenant', p_tenant::text, p_reason, NULL, p_key);
            IF v_new THEN
                UPDATE organizations SET status = p_status::record_status, updated_at = now()
                WHERE id = p_tenant;
                IF p_status = 'suspended' THEN
                    UPDATE workspaces SET status = 'suspended', updated_at = now()
                    WHERE tenant_id = p_tenant AND status = 'active';
                ELSE
                    UPDATE workspaces SET status = 'active', updated_at = now()
                    WHERE tenant_id = p_tenant AND status = 'suspended';
                END IF;
            END IF;
            RETURN QUERY SELECT v_new;
        END""",
    )
    _function(
        "admin_set_tenant_plan(p_admin uuid, p_tenant uuid, p_plan_code text, p_reason text, "
        "p_key text)",
        "TABLE(applied boolean, plan_version_id uuid)",
        """DECLARE v_role text; v_new boolean; v_version uuid; v_sub record;
        BEGIN
            v_role := _admin_assert(p_admin, 'super_admin');
            SELECT pv.id INTO v_version FROM plans p JOIN plan_versions pv ON pv.plan_id = p.id
            WHERE p.code = p_plan_code AND pv.status = 'active'
            ORDER BY pv.version DESC LIMIT 1;
            IF v_version IS NULL THEN
                RAISE EXCEPTION 'plan_not_found' USING ERRCODE = 'P0002';
            END IF;
            SELECT s.id, s.status::text AS status, s.plan_version_id INTO v_sub
            FROM subscriptions s WHERE s.tenant_id = p_tenant FOR UPDATE;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'subscription_not_found' USING ERRCODE = 'P0002';
            END IF;
            v_new := _admin_audit(p_admin, v_role, 'tenant.plan_override', p_tenant,
                'subscription', v_sub.id::text, p_reason,
                jsonb_build_object('plan_code', p_plan_code), p_key);
            IF v_new THEN
                UPDATE subscriptions SET plan_version_id = v_version, status = 'active',
                    current_period_start = LEAST(current_period_start, now()),
                    current_period_end = GREATEST(current_period_end, now() + interval '30 days'),
                    updated_at = now()
                WHERE id = v_sub.id;
                INSERT INTO subscription_events (id, tenant_id, source, from_status, to_status,
                    from_plan_version_id, to_plan_version_id, reason, actor_user_id)
                VALUES (gen_random_uuid(), p_tenant, 'admin_override', v_sub.status, 'active',
                    v_sub.plan_version_id, v_version, p_reason, p_admin);
            END IF;
            RETURN QUERY SELECT v_new, v_version;
        END""",
    )
    _function(
        "admin_list_users(p_admin uuid, p_query text, p_limit integer, p_offset integer, "
        "p_key text)",
        "TABLE(user_id uuid, email text, display_name text, status text, tenant_count bigint, "
        "created_at timestamptz, total_count bigint)",
        """DECLARE v_role text;
        BEGIN
            v_role := _admin_assert(p_admin, 'readonly');
            PERFORM _admin_audit(p_admin, v_role, 'user.search', NULL, 'user', NULL, NULL,
                jsonb_build_object('query_length', char_length(COALESCE(p_query, ''))), p_key);
            RETURN QUERY
            WITH filtered AS (
                SELECT u.id, u.email_normalized::text AS email, u.display_name::text AS name,
                    u.status::text AS status, u.created_at
                FROM platform_users u
                WHERE p_query IS NULL OR u.email_normalized ILIKE p_query ESCAPE '\\'
                   OR u.display_name ILIKE p_query ESCAPE '\\'
            )
            SELECT f.id, f.email, f.name, f.status,
                (SELECT count(DISTINCT m.tenant_id) FROM memberships m WHERE m.user_id = f.id),
                f.created_at, (SELECT count(*) FROM filtered)
            FROM filtered f ORDER BY f.created_at DESC, f.id
            LIMIT least(greatest(p_limit, 1), 200) OFFSET greatest(p_offset, 0);
        END""",
    )
    _function(
        "admin_list_platform_flags(p_admin uuid)",
        "TABLE(key text, enabled boolean, updated_at timestamptz)",
        """BEGIN
            PERFORM _admin_assert(p_admin, 'readonly');
            RETURN QUERY SELECT f.key::text, f.enabled, f.updated_at FROM feature_flags f
            WHERE f.tenant_id IS NULL ORDER BY f.key;
        END""",
        stable=True,
    )
    _function(
        "admin_set_platform_flag(p_admin uuid, p_flag text, p_enabled boolean, p_reason text, "
        "p_key text)",
        "boolean",
        """DECLARE v_role text; v_new boolean;
        BEGIN
            v_role := _admin_assert(p_admin, 'super_admin');
            v_new := _admin_audit(p_admin, v_role, 'feature_flag.set', NULL, 'feature_flag',
                p_flag, p_reason, jsonb_build_object('enabled', p_enabled), p_key);
            IF v_new THEN
                INSERT INTO feature_flags (id, tenant_id, key, enabled, updated_by)
                VALUES (gen_random_uuid(), NULL, p_flag, p_enabled, p_admin)
                ON CONFLICT (coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid), key)
                DO UPDATE SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by,
                    updated_at = now();
            END IF;
            RETURN v_new;
        END""",
    )
    _function(
        "admin_list_platform_stops(p_admin uuid)",
        "TABLE(id uuid, capability text, reason text, engaged_at timestamptz)",
        """BEGIN
            PERFORM _admin_assert(p_admin, 'readonly');
            RETURN QUERY SELECT e.id, e.capability::text, e.reason::text, e.created_at
            FROM emergency_stops e WHERE e.tenant_id IS NULL AND e.active ORDER BY e.created_at;
        END""",
        stable=True,
    )
    _function(
        "admin_engage_platform_stop(p_admin uuid, p_capability text, p_reason text, p_key text)",
        "boolean",
        """DECLARE v_role text; v_new boolean;
        BEGIN
            v_role := _admin_assert(p_admin, 'super_admin');
            v_new := _admin_audit(p_admin, v_role, 'emergency_stop.engage', NULL, 'emergency_stop',
                p_capability, p_reason, NULL, p_key);
            IF v_new THEN
                INSERT INTO emergency_stops (id, tenant_id, capability, reason, engaged_by)
                VALUES (gen_random_uuid(), NULL, p_capability, p_reason, p_admin)
                ON CONFLICT (coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid),
                    capability) WHERE active DO NOTHING;
            END IF;
            RETURN v_new;
        END""",
    )
    _function(
        "admin_release_platform_stop(p_admin uuid, p_capability text, p_reason text, p_key text)",
        "boolean",
        """DECLARE v_role text; v_new boolean;
        BEGIN
            v_role := _admin_assert(p_admin, 'super_admin');
            v_new := _admin_audit(p_admin, v_role, 'emergency_stop.release', NULL,
                'emergency_stop', p_capability, p_reason, NULL, p_key);
            IF v_new THEN
                UPDATE emergency_stops SET active = false, released_at = now(),
                    released_by = p_admin, updated_at = now()
                WHERE tenant_id IS NULL AND capability = p_capability AND active;
            END IF;
            RETURN v_new;
        END""",
    )
    _function(
        "admin_system_stats(p_admin uuid)",
        "TABLE(queued bigint, running bigint, dead_lettered bigint, failed bigint, "
        "oldest_queued_seconds bigint)",
        """BEGIN
            PERFORM _admin_assert(p_admin, 'readonly');
            RETURN QUERY SELECT
                count(*) FILTER (WHERE j.status = 'queued'),
                count(*) FILTER (WHERE j.status = 'running'),
                count(*) FILTER (WHERE j.status = 'dead_lettered'),
                count(*) FILTER (WHERE j.status = 'failed'),
                COALESCE(extract(epoch FROM now() - min(j.next_run_at)
                    FILTER (WHERE j.status = 'queued'))::bigint, 0)
            FROM jobs j;
        END""",
        stable=True,
    )
    _function(
        "admin_list_dead_letters(p_admin uuid, p_limit integer)",
        "TABLE(job_id uuid, tenant_id uuid, workspace_id uuid, job_type text, attempts integer, "
        "last_error_code text, finished_at timestamptz)",
        """BEGIN
            PERFORM _admin_assert(p_admin, 'readonly');
            RETURN QUERY SELECT j.id, j.tenant_id, j.workspace_id, j.type::text, j.attempts,
                j.last_error_code::text, j.finished_at
            FROM jobs j WHERE j.status = 'dead_lettered'
            ORDER BY j.finished_at DESC NULLS LAST LIMIT least(greatest(p_limit, 1), 200);
        END""",
        stable=True,
    )
    _function(
        "admin_retry_job(p_admin uuid, p_job uuid, p_key text)",
        "TABLE(tenant_id uuid, workspace_id uuid, applied boolean)",
        """DECLARE v_role text; v_new boolean; v_job record;
        BEGIN
            v_role := _admin_assert(p_admin, 'support');
            SELECT j.tenant_id, j.workspace_id INTO v_job FROM jobs j
            WHERE j.id = p_job AND j.status = 'dead_lettered';
            IF NOT FOUND THEN
                RAISE EXCEPTION 'job_not_found' USING ERRCODE = 'P0002';
            END IF;
            v_new := _admin_audit(p_admin, v_role, 'job.retry', v_job.tenant_id, 'job',
                p_job::text, NULL, NULL, p_key);
            IF v_new THEN
                UPDATE jobs SET status = 'queued', attempts = 0, next_run_at = now(),
                    finished_at = NULL, last_error_code = NULL, cancel_requested = false,
                    updated_at = now()
                WHERE id = p_job AND status = 'dead_lettered';
            END IF;
            RETURN QUERY SELECT v_job.tenant_id, v_job.workspace_id, v_new;
        END""",
    )
    _function(
        "admin_create_announcement(p_admin uuid, p_title text, p_body text, p_severity text, "
        "p_starts_at timestamptz, p_ends_at timestamptz, p_key text)",
        "TABLE(id uuid, applied boolean)",
        """DECLARE v_role text; v_new boolean; v_id uuid;
        BEGIN
            v_role := _admin_assert(p_admin, 'super_admin');
            v_new := _admin_audit(p_admin, v_role, 'announcement.create', NULL, 'announcement',
                NULL, p_title, NULL, p_key);
            IF v_new THEN
                INSERT INTO announcements (id, title, body, severity, starts_at, ends_at,
                    created_by, idempotency_key)
                VALUES (gen_random_uuid(), p_title, p_body, p_severity,
                    COALESCE(p_starts_at, now()), p_ends_at, p_admin, p_admin::text || '/' || p_key)
                RETURNING announcements.id INTO v_id;
            ELSE
                SELECT a.id INTO v_id FROM announcements a
                WHERE a.idempotency_key = p_admin::text || '/' || p_key;
            END IF;
            RETURN QUERY SELECT v_id, v_new;
        END""",
    )
    _function(
        "admin_list_announcements(p_admin uuid)",
        "TABLE(id uuid, title text, body text, severity text, starts_at timestamptz, "
        "ends_at timestamptz, created_at timestamptz)",
        """BEGIN
            PERFORM _admin_assert(p_admin, 'readonly');
            RETURN QUERY SELECT a.id, a.title::text, a.body::text, a.severity::text, a.starts_at,
                a.ends_at, a.created_at FROM announcements a
            ORDER BY a.starts_at DESC, a.id LIMIT 200;
        END""",
        stable=True,
    )
    _function(
        "admin_list_audit(p_admin uuid, p_limit integer)",
        "TABLE(id uuid, actor_user_id uuid, actor_role text, action text, "
        "target_tenant_id uuid, resource_type text, resource_id text, reason text, "
        "created_at timestamptz)",
        """BEGIN
            PERFORM _admin_assert(p_admin, 'readonly');
            RETURN QUERY SELECT e.id, e.actor_user_id, e.actor_role::text, e.action::text,
                e.target_tenant_id, e.resource_type::text, e.resource_id::text, e.reason::text,
                e.created_at
            FROM platform_audit_events e ORDER BY e.created_at DESC, e.id
            LIMIT least(greatest(p_limit, 1), 500);
        END""",
        stable=True,
    )

    # Billing helpers used by the webhook receiver and the grace sweeper.
    _function(
        "resolve_billing_customer(p_provider text, p_customer text)",
        "uuid",
        """DECLARE v uuid;
        BEGIN
            SELECT c.tenant_id INTO v FROM billing_customers c
            WHERE c.provider = p_provider AND c.provider_customer_id = p_customer;
            RETURN v;
        END""",
        stable=True,
    )
    _function(
        "billing_expire_grace(p_limit integer)",
        "TABLE(tenant_id uuid)",
        """BEGIN
            RETURN QUERY
            WITH due AS (
                SELECT s.id, s.tenant_id, s.plan_version_id FROM subscriptions s
                JOIN billing_customers c ON c.tenant_id = s.tenant_id
                WHERE s.status = 'grace' AND c.grace_until IS NOT NULL AND c.grace_until < now()
                ORDER BY c.grace_until LIMIT least(greatest(p_limit, 1), 1000)
                FOR UPDATE OF s SKIP LOCKED
            ), moved AS (
                UPDATE subscriptions s SET status = 'suspended', updated_at = now()
                FROM due WHERE s.id = due.id RETURNING s.tenant_id, s.plan_version_id
            ), logged AS (
                INSERT INTO subscription_events (id, tenant_id, source, from_status, to_status,
                    from_plan_version_id, to_plan_version_id, reason)
                SELECT gen_random_uuid(), m.tenant_id, 'grace_expired', 'grace', 'suspended',
                    m.plan_version_id, m.plan_version_id, 'grace period elapsed' FROM moved m
            )
            SELECT m.tenant_id FROM moved m;
            -- Trials that ended without a provider subscription stop accepting writes.
            RETURN QUERY
            WITH moved AS (
                UPDATE subscriptions s SET status = 'expired', updated_at = now()
                WHERE s.status = 'trial' AND s.current_period_end < now()
                  AND NOT EXISTS (SELECT 1 FROM billing_customers c
                      WHERE c.tenant_id = s.tenant_id AND c.provider_subscription_id IS NOT NULL)
                RETURNING s.tenant_id, s.plan_version_id
            ), logged AS (
                INSERT INTO subscription_events (id, tenant_id, source, from_status, to_status,
                    from_plan_version_id, to_plan_version_id, reason)
                SELECT gen_random_uuid(), m.tenant_id, 'trial_expired', 'trial', 'expired',
                    m.plan_version_id, m.plan_version_id, 'trial ended without subscription'
                FROM moved m
            )
            SELECT m.tenant_id FROM moved m;
        END""",
    )


FUNCTION_SIGNATURES = (
    "billing_expire_grace(integer)",
    "resolve_billing_customer(text, text)",
    "admin_list_audit(uuid, integer)",
    "admin_list_announcements(uuid)",
    "admin_create_announcement(uuid, text, text, text, timestamptz, timestamptz, text)",
    "admin_retry_job(uuid, uuid, text)",
    "admin_list_dead_letters(uuid, integer)",
    "admin_system_stats(uuid)",
    "admin_release_platform_stop(uuid, text, text, text)",
    "admin_engage_platform_stop(uuid, text, text, text)",
    "admin_list_platform_stops(uuid)",
    "admin_set_platform_flag(uuid, text, boolean, text, text)",
    "admin_list_platform_flags(uuid)",
    "admin_list_users(uuid, text, integer, integer, text)",
    "admin_set_tenant_plan(uuid, uuid, text, text, text)",
    "admin_set_tenant_status(uuid, uuid, text, text, text)",
    "admin_list_tenants(uuid, uuid, text, text, integer, integer)",
    "admin_record_action(uuid, text, text, uuid, text, text, text, text)",
    "platform_admin_role(text, text)",
    "_admin_audit(uuid, text, text, uuid, text, text, text, jsonb, text)",
    "_admin_assert(uuid, text)",
)


def downgrade() -> None:
    for signature in FUNCTION_SIGNATURES:
        op.execute(f"DROP FUNCTION IF EXISTS {signature}")
    for table, command in (
        ("subscription_events", "insert"),
        ("subscriptions", "update"),
        ("workspaces", "update"),
        ("organizations", "update"),
        ("billing_customers", "select"),
        ("subscriptions", "select"),
        ("memberships", "select"),
        ("workspaces", "select"),
        ("organizations", "select"),
    ):
        op.execute(f'DROP POLICY IF EXISTS "{table}_owner_{command}" ON "{table}"')
    for table in (
        "announcements",
        "platform_audit_events",
        "platform_admins",
        "billing_prices",
        "support_access_grants",
        "subscription_events",
        "billing_events",
        "invoices",
        "billing_customers",
    ):
        op.drop_table(table)
