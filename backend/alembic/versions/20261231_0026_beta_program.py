# ruff: noqa: E501, S608
"""Private beta program: platform-level waitlist and tenant-scoped in-app feedback.

* ``beta_requests`` is PLATFORM data, not tenant data: an applicant is not a tenant member yet, so
  there is no organization to own the row. Like ``platform_admins`` it has no runtime-role grant;
  it is reached only through narrow SECURITY DEFINER functions. Public functions
  (``beta_submit``, ``beta_confirm``, ``beta_erase``) take no identity and can only create a row,
  prove an email address with a token, or delete a row with its erase token. Admin functions
  re-verify the caller's platform role and write ``platform_audit_events`` in the same transaction.
* ``feedback_reports`` is tenant-owned (forced RLS). Platform admins reach it only through
  ``admin_list_feedback`` (metadata: no message, no page URL) and ``admin_set_feedback_status``;
  message content needs an approved support-access grant (enforced in the API layer).
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "20261231_0026"
down_revision: str | None = "20261231_0025"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TENANT_EXPRESSION = "NULLIF(current_setting('aura.tenant_id', true), '')::uuid"
FUNCTION_HEADER = "LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp"

BETA_COLUMNS = (
    "id uuid, name text, email text, company text, website text, interest text, "
    "consent_text_version text, consent_at timestamptz, status text, confirmed_at timestamptz, "
    "confirmation_sent_at timestamptz, reviewed_by uuid, reviewed_at timestamptz, "
    "review_note text, created_at timestamptz"
)
BETA_SELECT = (
    "b.id, b.name::text, b.email::text, b.company::text, b.website::text, b.interest::text, "
    "b.consent_text_version::text, b.consent_at, b.status::text, b.confirmed_at, "
    "b.confirmation_sent_at, b.reviewed_by, b.reviewed_at, b.review_note::text, b.created_at"
)


def _function(signature: str, returns: str, body: str, *, stable: bool = False) -> None:
    volatility = "STABLE " if stable else ""
    op.execute(
        f"CREATE FUNCTION {signature} RETURNS {returns} {FUNCTION_HEADER} {volatility}AS $$\n"
        f"#variable_conflict use_column\n{body}\n$$"
    )
    name = signature.split("(", 1)[0]
    args = signature[signature.index("(") + 1 : signature.rindex(")")]
    types = ", ".join(part.strip().split(" ", 1)[1] for part in args.split(","))
    op.execute(f"REVOKE ALL ON FUNCTION {name}({types}) FROM PUBLIC")
    op.execute(f"GRANT EXECUTE ON FUNCTION {name}({types}) TO aura_runtime")


def upgrade() -> None:
    op.create_table(
        "beta_requests",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("name", sa.String(120), nullable=False),
        sa.Column("email", sa.String(254), nullable=False),
        sa.Column("company", sa.String(160), nullable=False),
        sa.Column("website", sa.String(300), nullable=False),
        sa.Column("interest", sa.String(1500), nullable=False),
        sa.Column("consent_text_version", sa.String(40), nullable=False),
        sa.Column("consent_text_sha256", sa.String(64), nullable=False),
        sa.Column("consent_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("ip_prefix", sa.String(64)),
        sa.Column("user_agent_sha256", sa.String(64)),
        sa.Column("status", sa.String(12), server_default="unconfirmed", nullable=False),
        sa.Column("confirm_token_hash", sa.String(64)),
        sa.Column("confirm_expires_at", sa.DateTime(timezone=True)),
        sa.Column("erase_token_hash", sa.String(64)),
        sa.Column("confirmation_sent_at", sa.DateTime(timezone=True)),
        sa.Column("confirmed_at", sa.DateTime(timezone=True)),
        sa.Column("reviewed_by", sa.Uuid()),
        sa.Column("reviewed_at", sa.DateTime(timezone=True)),
        sa.Column("review_note", sa.String(500)),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint(
            "status IN ('unconfirmed', 'confirmed', 'approved', 'declined')",
            name="ck_beta_requests_status",
        ),
        sa.ForeignKeyConstraint(["reviewed_by"], ["platform_users.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id", name="pk_beta_requests"),
    )
    op.execute("CREATE UNIQUE INDEX uq_beta_requests_email ON beta_requests (lower(email))")
    op.execute(
        "CREATE INDEX ix_beta_requests_confirm_hash ON beta_requests (confirm_token_hash) "
        "WHERE confirm_token_hash IS NOT NULL"
    )
    op.execute(
        "CREATE INDEX ix_beta_requests_erase_hash ON beta_requests (erase_token_hash) "
        "WHERE erase_token_hash IS NOT NULL"
    )
    op.create_index("ix_beta_requests_status", "beta_requests", ["status", "created_at"])
    # beta_requests: deliberately no runtime grant (platform_admins pattern).

    op.create_table(
        "feedback_reports",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
        sa.Column("submitted_by_user_id", sa.Uuid()),
        sa.Column("kind", sa.String(16), nullable=False),
        sa.Column("severity", sa.String(8)),
        sa.Column("message", sa.String(4000), nullable=False),
        sa.Column("page_url", sa.String(500)),
        sa.Column("status", sa.String(10), server_default="new", nullable=False),
        sa.Column("status_changed_by", sa.Uuid()),
        sa.Column("status_changed_at", sa.DateTime(timezone=True)),
        sa.Column("idempotency_key", sa.String(120), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint(
            "kind IN ('feedback', 'bug', 'feature_request')", name="ck_feedback_reports_kind"
        ),
        sa.CheckConstraint(
            "severity IS NULL OR severity IN ('low', 'medium', 'high', 'critical')",
            name="ck_feedback_reports_severity",
        ),
        sa.CheckConstraint(
            "status IN ('new', 'triaged', 'resolved')", name="ck_feedback_reports_status"
        ),
        sa.CheckConstraint("length(trim(message)) > 0", name="ck_feedback_reports_message"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id"],
            ["workspaces.tenant_id", "workspaces.id"],
            name="fk_feedback_reports_tenant_workspace",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["submitted_by_user_id"], ["platform_users.id"], ondelete="SET NULL"
        ),
        sa.PrimaryKeyConstraint("id", name="pk_feedback_reports"),
        sa.UniqueConstraint("tenant_id", "id", name="uq_feedback_reports_tenant_id"),
        sa.UniqueConstraint("tenant_id", "idempotency_key", name="uq_feedback_reports_idempotency"),
    )
    op.create_index(
        "ix_feedback_reports_tenant_status",
        "feedback_reports",
        ["tenant_id", "status", "created_at"],
    )
    op.execute('ALTER TABLE "feedback_reports" ENABLE ROW LEVEL SECURITY')
    op.execute('ALTER TABLE "feedback_reports" FORCE ROW LEVEL SECURITY')
    predicate = f"tenant_id = {TENANT_EXPRESSION}"
    op.execute(
        'CREATE POLICY "feedback_reports_tenant_isolation" ON "feedback_reports" '
        f"FOR ALL TO aura_runtime USING ({predicate}) WITH CHECK ({predicate})"
    )
    # Lets the SECURITY DEFINER admin functions (running as the owner) pass FORCE RLS.
    op.execute(
        'CREATE POLICY "feedback_reports_owner_select" ON "feedback_reports" '
        "FOR SELECT TO CURRENT_USER USING (true)"
    )
    op.execute(
        'CREATE POLICY "feedback_reports_owner_update" ON "feedback_reports" '
        "FOR UPDATE TO CURRENT_USER USING (true)"
    )
    op.execute("GRANT SELECT, INSERT, UPDATE ON feedback_reports TO aura_runtime")

    _public_functions()
    _admin_functions()


def _public_functions() -> None:
    _function(
        "beta_submit(p_name text, p_email text, p_company text, p_website text, p_interest text, "
        "p_cv text, p_csha text, p_ip text, p_ua text, p_confirm_hash text, p_erase_hash text, "
        "p_expires timestamptz)",
        "TABLE(id uuid, created boolean)",
        """DECLARE v_id uuid; v_row beta_requests%ROWTYPE;
        BEGIN
            INSERT INTO beta_requests (id, name, email, company, website, interest,
                consent_text_version, consent_text_sha256, consent_at, ip_prefix,
                user_agent_sha256, confirm_token_hash, confirm_expires_at, erase_token_hash)
            VALUES (gen_random_uuid(), p_name, p_email, p_company, p_website, p_interest, p_cv,
                p_csha, now(), p_ip, p_ua, p_confirm_hash, p_expires, p_erase_hash)
            ON CONFLICT (lower(email)) DO NOTHING RETURNING beta_requests.id INTO v_id;
            IF v_id IS NOT NULL THEN
                INSERT INTO platform_audit_events (id, actor_user_id, actor_role, action,
                    resource_type, resource_id, idempotency_key)
                VALUES (gen_random_uuid(), NULL, 'public', 'beta_request.submit',
                    'beta_request', v_id::text, gen_random_uuid()::text);
                RETURN QUERY SELECT v_id, true;
                RETURN;
            END IF;
            -- Existing applicant: an unconfirmed one may get a fresh confirmation link, at most
            -- every ten minutes; the caller's response is identical either way.
            SELECT * INTO v_row FROM beta_requests b WHERE lower(b.email) = lower(p_email);
            IF v_row.status = 'unconfirmed'
               AND (v_row.confirmation_sent_at IS NULL
                    OR v_row.confirmation_sent_at < now() - interval '10 minutes') THEN
                UPDATE beta_requests SET confirm_token_hash = p_confirm_hash,
                    confirm_expires_at = p_expires, erase_token_hash = p_erase_hash,
                    updated_at = now() WHERE beta_requests.id = v_row.id;
                RETURN QUERY SELECT v_row.id, true;
                RETURN;
            END IF;
            RETURN QUERY SELECT v_row.id, false;
        END""",
    )
    _function(
        "beta_mark_sent(p_id uuid)",
        "void",
        """BEGIN
            UPDATE beta_requests SET confirmation_sent_at = now() WHERE id = p_id;
        END""",
    )
    _function(
        "beta_confirm(p_hash text)",
        "text",
        """DECLARE v_row beta_requests%ROWTYPE;
        BEGIN
            SELECT * INTO v_row FROM beta_requests WHERE confirm_token_hash = p_hash;
            IF NOT FOUND OR v_row.confirm_expires_at IS NULL OR v_row.confirm_expires_at <= now() THEN
                RETURN 'invalid';
            END IF;
            IF v_row.confirmed_at IS NOT NULL THEN
                RETURN 'already_confirmed';
            END IF;
            UPDATE beta_requests SET confirmed_at = now(), updated_at = now(),
                status = CASE WHEN status = 'unconfirmed' THEN 'confirmed' ELSE status END
            WHERE id = v_row.id;
            INSERT INTO platform_audit_events (id, actor_user_id, actor_role, action,
                resource_type, resource_id, idempotency_key)
            VALUES (gen_random_uuid(), NULL, 'public', 'beta_request.confirm',
                'beta_request', v_row.id::text, gen_random_uuid()::text);
            RETURN 'confirmed';
        END""",
    )
    _function(
        "beta_erase(p_hash text)",
        "boolean",
        """DECLARE v_id uuid;
        BEGIN
            DELETE FROM beta_requests WHERE erase_token_hash = p_hash RETURNING id INTO v_id;
            IF v_id IS NULL THEN
                RETURN false;
            END IF;
            INSERT INTO platform_audit_events (id, actor_user_id, actor_role, action,
                resource_type, resource_id, idempotency_key)
            VALUES (gen_random_uuid(), NULL, 'public', 'beta_request.erase',
                'beta_request', v_id::text, gen_random_uuid()::text);
            RETURN true;
        END""",
    )


def _admin_functions() -> None:
    _function(
        "admin_list_beta_requests(p_admin uuid, p_status text, p_limit integer, p_offset integer)",
        f"TABLE({BETA_COLUMNS}, total_count bigint)",
        f"""BEGIN
            PERFORM _admin_assert(p_admin, 'readonly');
            RETURN QUERY SELECT {BETA_SELECT}, count(*) OVER () FROM beta_requests b
            WHERE p_status IS NULL OR b.status = p_status
            ORDER BY b.created_at DESC, b.id
            LIMIT least(greatest(p_limit, 1), 100) OFFSET greatest(p_offset, 0);
        END""",
        stable=True,
    )
    _function(
        "admin_get_beta_request(p_admin uuid, p_id uuid, p_key text)",
        f"TABLE({BETA_COLUMNS})",
        f"""DECLARE v_role text;
        BEGIN
            v_role := _admin_assert(p_admin, 'support');
            PERFORM _admin_audit(p_admin, v_role, 'beta_request.export', NULL, 'beta_request',
                p_id::text, NULL, NULL, p_key);
            RETURN QUERY SELECT {BETA_SELECT} FROM beta_requests b WHERE b.id = p_id;
        END""",
    )
    _function(
        "admin_review_beta_request(p_admin uuid, p_id uuid, p_decision text, p_note text, "
        "p_key text)",
        "boolean",
        """DECLARE v_role text; v_new boolean;
        BEGIN
            v_role := _admin_assert(p_admin, 'support');
            IF p_decision NOT IN ('approved', 'declined') THEN
                RAISE EXCEPTION 'invalid_status' USING ERRCODE = '22023';
            END IF;
            IF NOT EXISTS (SELECT 1 FROM beta_requests WHERE id = p_id) THEN
                RAISE EXCEPTION 'beta_request_not_found' USING ERRCODE = 'P0002';
            END IF;
            v_new := _admin_audit(p_admin, v_role, 'beta_request.' || p_decision, NULL,
                'beta_request', p_id::text, p_note, NULL, p_key);
            IF v_new THEN
                UPDATE beta_requests SET status = p_decision, reviewed_by = p_admin,
                    reviewed_at = now(), review_note = p_note, updated_at = now()
                WHERE id = p_id;
            END IF;
            RETURN v_new;
        END""",
    )
    _function(
        "admin_delete_beta_request(p_admin uuid, p_id uuid, p_reason text, p_key text)",
        "boolean",
        """DECLARE v_role text; v_new boolean;
        BEGIN
            v_role := _admin_assert(p_admin, 'support');
            IF NOT EXISTS (SELECT 1 FROM beta_requests WHERE id = p_id) THEN
                IF EXISTS (SELECT 1 FROM platform_audit_events e WHERE e.actor_user_id = p_admin
                           AND e.action = 'beta_request.erase' AND e.idempotency_key = p_key) THEN
                    RETURN false;
                END IF;
                RAISE EXCEPTION 'beta_request_not_found' USING ERRCODE = 'P0002';
            END IF;
            v_new := _admin_audit(p_admin, v_role, 'beta_request.erase', NULL, 'beta_request',
                p_id::text, p_reason, NULL, p_key);
            IF v_new THEN
                DELETE FROM beta_requests WHERE id = p_id;
            END IF;
            RETURN v_new;
        END""",
    )
    _function(
        "admin_list_feedback(p_admin uuid, p_tenant uuid, p_status text, p_limit integer, "
        "p_offset integer)",
        "TABLE(id uuid, tenant_id uuid, tenant_name text, kind text, severity text, status text, "
        "message_length integer, created_at timestamptz, status_changed_at timestamptz, "
        "total_count bigint)",
        """BEGIN
            PERFORM _admin_assert(p_admin, 'readonly');
            RETURN QUERY SELECT f.id, f.tenant_id, o.name::text, f.kind::text, f.severity::text,
                f.status::text, length(f.message), f.created_at, f.status_changed_at,
                count(*) OVER ()
            FROM feedback_reports f JOIN organizations o ON o.id = f.tenant_id
            WHERE (p_tenant IS NULL OR f.tenant_id = p_tenant)
              AND (p_status IS NULL OR f.status = p_status)
            ORDER BY f.created_at DESC, f.id
            LIMIT least(greatest(p_limit, 1), 100) OFFSET greatest(p_offset, 0);
        END""",
        stable=True,
    )
    _function(
        "admin_set_feedback_status(p_admin uuid, p_id uuid, p_status text, p_reason text, "
        "p_key text)",
        "boolean",
        """DECLARE v_role text; v_row feedback_reports%ROWTYPE; v_new boolean;
        BEGIN
            v_role := _admin_assert(p_admin, 'support');
            SELECT * INTO v_row FROM feedback_reports WHERE id = p_id;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'feedback_not_found' USING ERRCODE = 'P0002';
            END IF;
            IF NOT ((v_row.status = 'new' AND p_status IN ('triaged', 'resolved'))
                 OR (v_row.status = 'triaged' AND p_status = 'resolved')
                 OR (v_row.status = 'resolved' AND p_status = 'triaged')) THEN
                IF EXISTS (SELECT 1 FROM platform_audit_events e WHERE e.actor_user_id = p_admin
                           AND e.action = 'feedback.' || p_status AND e.idempotency_key = p_key) THEN
                    RETURN false;
                END IF;
                RAISE EXCEPTION 'invalid_transition' USING ERRCODE = '22023';
            END IF;
            v_new := _admin_audit(p_admin, v_role, 'feedback.' || p_status, v_row.tenant_id,
                'feedback_report', p_id::text, p_reason, NULL, p_key);
            IF v_new THEN
                UPDATE feedback_reports SET status = p_status, status_changed_by = p_admin,
                    status_changed_at = now(), updated_at = now() WHERE id = p_id;
            END IF;
            RETURN v_new;
        END""",
    )


def downgrade() -> None:
    for name, types in (
        ("admin_set_feedback_status", "uuid, uuid, text, text, text"),
        ("admin_list_feedback", "uuid, uuid, text, integer, integer"),
        ("admin_delete_beta_request", "uuid, uuid, text, text"),
        ("admin_review_beta_request", "uuid, uuid, text, text, text"),
        ("admin_get_beta_request", "uuid, uuid, text"),
        ("admin_list_beta_requests", "uuid, text, integer, integer"),
        ("beta_erase", "text"),
        ("beta_confirm", "text"),
        ("beta_mark_sent", "uuid"),
        (
            "beta_submit",
            "text, text, text, text, text, text, text, text, text, text, text, timestamptz",
        ),
    ):
        op.execute(f"DROP FUNCTION IF EXISTS {name}({types})")
    op.drop_table("feedback_reports")
    op.drop_table("beta_requests")
