"""Add platform security events and first-login platform user provisioning."""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "20261224_0007"
down_revision: str | None = "20261223_0006"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

EVENT_TYPES = (
    "sign_in_succeeded",
    "sign_in_failed",
    "sign_out",
    "session_revoked",
    "session_expired",
)


def upgrade() -> None:
    event_list = ", ".join(f"'{value}'" for value in EVENT_TYPES)
    op.create_table(
        "security_events",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("event_type", sa.String(40), nullable=False),
        sa.Column("outcome", sa.String(20), nullable=False),
        sa.Column("reason", sa.String(80)),
        sa.Column("issuer", sa.String(500)),
        sa.Column("subject_hash", sa.String(64)),
        sa.Column("user_id", sa.Uuid()),
        sa.Column("ip_prefix", sa.String(64)),
        sa.Column("user_agent", sa.String(200)),
        sa.Column("correlation_id", sa.String(64), nullable=False),
        sa.Column(
            "occurred_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint(f"event_type IN ({event_list})", name="type"),
        sa.CheckConstraint("outcome IN ('success', 'failure')", name="outcome"),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["platform_users.id"],
            name="fk_security_events_user_id_platform_users",
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_security_events"),
    )
    op.create_index("ix_security_events_occurred", "security_events", ["occurred_at"])
    op.create_index(
        "ix_security_events_subject", "security_events", ["subject_hash", "occurred_at"]
    )

    # Platform-scoped and append-only for the runtime role: INSERT only, by grant and by RLS.
    op.execute("REVOKE ALL ON security_events FROM PUBLIC")
    op.execute("GRANT INSERT ON security_events TO aura_runtime")
    op.execute("ALTER TABLE security_events ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE security_events FORCE ROW LEVEL SECURITY")
    op.execute(
        'CREATE POLICY "security_events_runtime_insert" ON security_events '
        "FOR INSERT TO aura_runtime WITH CHECK (true)"
    )

    op.execute(
        """
        CREATE FUNCTION provision_platform_user(
            p_issuer text, p_subject text, p_email text, p_display_name text
        )
        RETURNS uuid
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = public, pg_temp
        AS $$
        DECLARE
            v_id uuid;
            v_email text;
            v_name text;
        BEGIN
            IF coalesce(btrim(p_issuer), '') = '' OR coalesce(btrim(p_subject), '') = '' THEN
                RAISE EXCEPTION 'issuer and subject are required';
            END IF;
            v_name := left(coalesce(nullif(btrim(p_display_name), ''), 'AURA user'), 160);
            -- A claimed email is only a hint. When absent or already owned by another identity,
            -- a non-routable placeholder keeps the unique address constraint safe.
            v_email := lower(left(btrim(coalesce(p_email, '')), 320));
            IF v_email = '' OR EXISTS (
                SELECT 1 FROM platform_users
                WHERE email_normalized = v_email
                  AND NOT (identity_issuer = p_issuer AND identity_subject = p_subject)
            ) THEN
                v_email := md5(p_issuer || chr(31) || p_subject) || '@identity.invalid';
            END IF;

            INSERT INTO platform_users (
                id, identity_issuer, identity_subject, email_normalized, display_name
            )
            VALUES (gen_random_uuid(), p_issuer, p_subject, v_email, v_name)
            ON CONFLICT (identity_issuer, identity_subject)
            DO UPDATE SET display_name = EXCLUDED.display_name, updated_at = now()
            RETURNING id INTO v_id;
            RETURN v_id;
        END
        $$
        """
    )
    op.execute("REVOKE ALL ON FUNCTION provision_platform_user(text, text, text, text) FROM PUBLIC")
    op.execute(
        "GRANT EXECUTE ON FUNCTION provision_platform_user(text, text, text, text) TO aura_runtime"
    )


def downgrade() -> None:
    op.execute("DROP FUNCTION IF EXISTS provision_platform_user(text, text, text, text)")
    op.execute('DROP POLICY IF EXISTS "security_events_runtime_insert" ON security_events')
    op.drop_index("ix_security_events_subject", table_name="security_events")
    op.drop_index("ix_security_events_occurred", table_name="security_events")
    op.drop_table("security_events")
