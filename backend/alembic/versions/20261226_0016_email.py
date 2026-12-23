"""Consent-based email: contacts, consents, suppressions, lists, forms, campaigns, leads."""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "20261226_0016"
down_revision: str | None = "20261226_0017"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TENANT_EXPRESSION = "NULLIF(current_setting('aura.tenant_id', true), '')::uuid"
ZERO = "'00000000-0000-0000-0000-000000000000'::uuid"
S, W = "tenant_id", "workspace_id"
TABLES = (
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
GRANTS = {
    "consents": "SELECT, INSERT",
    "suppressions": "SELECT, INSERT",
    "email_events": "SELECT, INSERT",
    "email_imports": "SELECT, INSERT",
    "email_settings": "SELECT, INSERT, UPDATE",
    "email_tokens": "SELECT, INSERT, UPDATE",
}


def _in(column: str, values: Sequence[str]) -> str:
    return f"{column} IN ({', '.join(repr(v) for v in values)})"


def _ts(updated: bool = True) -> list[sa.Column]:
    columns = [
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        )
    ]
    if updated:
        columns.append(
            sa.Column(
                "updated_at",
                sa.DateTime(timezone=True),
                server_default=sa.func.now(),
                nullable=False,
            )
        )
    return columns


def _table(name: str, *items: sa.SchemaItem, unique_scope: bool = True) -> None:
    """Tenant-owned table: id, tenant_id, workspace_id and the composite workspace FK."""
    parts: list[sa.SchemaItem] = [
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column(S, sa.Uuid(), nullable=False),
        sa.Column(W, sa.Uuid(), nullable=False),
        *items,
        sa.ForeignKeyConstraint(
            [S, W],
            ["workspaces.tenant_id", "workspaces.id"],
            name=f"fk_{name}_tenant_workspace",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name=f"pk_{name}"),
    ]
    if unique_scope:
        parts.append(sa.UniqueConstraint(S, W, "id", name=f"uq_{name}_scope_id"))
    op.create_table(name, *parts)


def _child_fk(table: str, column: str, parent: str, *, ondelete: str = "CASCADE") -> sa.SchemaItem:
    return sa.ForeignKeyConstraint(
        [S, W, column],
        [f"{parent}.tenant_id", f"{parent}.workspace_id", f"{parent}.id"],
        name=f"fk_{table}_{column}_{parent}",
        ondelete=ondelete,
    )


def _policy(table: str, grants: str) -> None:
    op.execute(f'ALTER TABLE "{table}" ENABLE ROW LEVEL SECURITY')
    op.execute(f'ALTER TABLE "{table}" FORCE ROW LEVEL SECURITY')
    predicate = f"tenant_id = {TENANT_EXPRESSION}"
    op.execute(
        f'CREATE POLICY "{table}_tenant_isolation" ON "{table}" '
        f"FOR ALL TO aura_runtime USING ({predicate}) WITH CHECK ({predicate})"
    )
    op.execute(f'GRANT {grants} ON "{table}" TO aura_runtime')


def upgrade() -> None:
    # Composite key so signup forms and leads can reference products with tenant integrity.
    op.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_products_tenant_workspace_id "
        "ON products (tenant_id, workspace_id, id)"
    )

    _table(
        "email_settings",
        sa.Column("sender_name", sa.String(100)),
        sa.Column("sender_email", sa.String(254)),
        sa.Column("reply_to", sa.String(254)),
        sa.Column("postal_address", sa.String(500)),
        sa.Column("smtp_host", sa.String(253)),
        sa.Column("smtp_port", sa.Integer()),
        sa.Column("smtp_security", sa.String(10), server_default="starttls", nullable=False),
        sa.Column("smtp_username", sa.String(200)),
        sa.Column("smtp_password_sealed", sa.Text()),
        sa.Column("tracking_enabled", sa.Boolean(), server_default=sa.false(), nullable=False),
        sa.Column("webhook_token_hash", sa.String(64)),
        sa.Column("webhook_secret_sealed", sa.Text()),
        sa.Column("version", sa.Integer(), server_default="1", nullable=False),
        sa.Column("updated_by", sa.Uuid()),
        *_ts(),
        sa.CheckConstraint(
            _in("smtp_security", ["starttls", "ssl", "none"]), name="ck_email_settings_security"
        ),
        sa.UniqueConstraint(S, W, name="uq_email_settings_workspace"),
        sa.UniqueConstraint("webhook_token_hash", name="uq_email_settings_webhook_token"),
    )
    _table(
        "contacts",
        sa.Column("email", sa.String(254), nullable=False),
        sa.Column("email_hash", sa.String(64), nullable=False),
        sa.Column("name", sa.String(200)),
        sa.Column("source", sa.String(30), nullable=False),
        sa.Column("status", sa.String(12), server_default="active", nullable=False),
        *_ts(),
        sa.CheckConstraint(
            _in("source", ["signup_form", "import_with_consent", "manual"]),
            name="ck_contacts_source",
        ),
        sa.CheckConstraint(_in("status", ["active", "suppressed"]), name="ck_contacts_status"),
        sa.UniqueConstraint(S, W, "email_hash", name="uq_contacts_email"),
    )
    op.create_index("ix_contacts_scope_created", "contacts", [S, W, "created_at"])

    _table(
        "consents",
        sa.Column("seq", sa.BigInteger(), sa.Identity(always=True), nullable=False),
        sa.Column("contact_id", sa.Uuid(), nullable=False),
        sa.Column("purpose", sa.String(20), nullable=False),
        sa.Column("method", sa.String(20), nullable=False),
        sa.Column("status", sa.String(10), nullable=False),
        sa.Column("evidence", postgresql.JSONB(), server_default="{}", nullable=False),
        *_ts(updated=False),
        sa.CheckConstraint(
            _in("purpose", ["newsletter", "product_updates"]), name="ck_consents_purpose"
        ),
        sa.CheckConstraint(
            _in("method", ["double_opt_in", "imported_attested"]), name="ck_consents_method"
        ),
        sa.CheckConstraint(
            _in("status", ["pending", "granted", "withdrawn"]), name="ck_consents_status"
        ),
        _child_fk("consents", "contact_id", "contacts"),
    )
    op.create_index(
        "ix_consents_contact_purpose", "consents", [S, W, "contact_id", "purpose", "seq"]
    )

    _table(
        "suppressions",
        sa.Column("email_hash", sa.String(64), nullable=False),
        sa.Column("reason", sa.String(15), nullable=False),
        *_ts(updated=False),
        sa.CheckConstraint(
            _in("reason", ["unsubscribed", "bounced", "complained", "manual"]),
            name="ck_suppressions_reason",
        ),
        sa.UniqueConstraint(S, "email_hash", name="uq_suppressions_tenant_email"),
        unique_scope=False,
    )

    _table(
        "email_lists",
        sa.Column("name", sa.String(120), nullable=False),
        sa.Column("description", sa.String(500)),
        sa.Column("purpose", sa.String(20), server_default="newsletter", nullable=False),
        sa.Column("idempotency_key", sa.String(160), nullable=False),
        *_ts(),
        sa.CheckConstraint(
            _in("purpose", ["newsletter", "product_updates"]), name="ck_email_lists_purpose"
        ),
        sa.UniqueConstraint(S, W, "name", name="uq_email_lists_name"),
        sa.UniqueConstraint(S, "idempotency_key", name="uq_email_lists_idempotency"),
    )
    op.create_table(
        "email_list_members",
        sa.Column(S, sa.Uuid(), nullable=False),
        sa.Column(W, sa.Uuid(), nullable=False),
        sa.Column("list_id", sa.Uuid(), nullable=False),
        sa.Column("contact_id", sa.Uuid(), nullable=False),
        *_ts(updated=False),
        _child_fk("email_list_members", "list_id", "email_lists"),
        _child_fk("email_list_members", "contact_id", "contacts"),
        sa.PrimaryKeyConstraint("list_id", "contact_id", name="pk_email_list_members"),
    )
    op.create_index("ix_email_list_members_contact", "email_list_members", [S, W, "contact_id"])

    _table(
        "signup_forms",
        sa.Column("name", sa.String(120), nullable=False),
        sa.Column("token_hash", sa.String(64), nullable=False),
        sa.Column("token_prefix", sa.String(12), nullable=False),
        sa.Column("list_id", sa.Uuid(), nullable=False),
        sa.Column("product_id", sa.Uuid()),
        sa.Column("purpose", sa.String(20), server_default="newsletter", nullable=False),
        sa.Column("consent_texts", postgresql.JSONB(), nullable=False),
        sa.Column("current_consent_version", sa.String(40), nullable=False),
        sa.Column("allowed_origins", postgresql.JSONB(), server_default="[]", nullable=False),
        sa.Column("status", sa.String(10), server_default="active", nullable=False),
        sa.Column("idempotency_key", sa.String(160), nullable=False),
        *_ts(),
        sa.CheckConstraint(
            _in("purpose", ["newsletter", "product_updates"]), name="ck_signup_forms_purpose"
        ),
        sa.CheckConstraint(_in("status", ["active", "disabled"]), name="ck_signup_forms_status"),
        sa.UniqueConstraint("token_hash", name="uq_signup_forms_token"),
        sa.UniqueConstraint(S, "idempotency_key", name="uq_signup_forms_idempotency"),
        _child_fk("signup_forms", "list_id", "email_lists", ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(
            [S, W, "product_id"],
            ["products.tenant_id", "products.workspace_id", "products.id"],
            name="fk_signup_forms_product",
            ondelete="SET NULL (product_id)",
        ),
    )

    _table(
        "email_tokens",
        sa.Column("token_hash", sa.String(64), nullable=False),
        sa.Column("purpose", sa.String(12), nullable=False),
        sa.Column("contact_id", sa.Uuid(), nullable=False),
        sa.Column("consent_id", sa.Uuid()),
        sa.Column("form_id", sa.Uuid()),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("used_at", sa.DateTime(timezone=True)),
        *_ts(updated=False),
        sa.CheckConstraint(
            _in("purpose", ["confirm", "unsubscribe"]), name="ck_email_tokens_purpose"
        ),
        sa.UniqueConstraint("token_hash", name="uq_email_tokens_hash"),
        _child_fk("email_tokens", "contact_id", "contacts"),
    )

    _table(
        "email_campaigns",
        sa.Column("name", sa.String(160), nullable=False),
        sa.Column("subject", sa.String(200), nullable=False),
        sa.Column("preheader", sa.String(200)),
        sa.Column("body_text", sa.Text(), nullable=False),
        sa.Column("content_asset_id", sa.Uuid()),
        sa.Column("list_id", sa.Uuid(), nullable=False),
        sa.Column("status", sa.String(12), server_default="draft", nullable=False),
        sa.Column("scheduled_at", sa.DateTime(timezone=True)),
        sa.Column("started_at", sa.DateTime(timezone=True)),
        sa.Column("finished_at", sa.DateTime(timezone=True)),
        sa.Column("last_error_code", sa.String(80)),
        sa.Column("version", sa.Integer(), server_default="1", nullable=False),
        sa.Column("created_by", sa.Uuid(), nullable=False),
        sa.Column("idempotency_key", sa.String(160), nullable=False),
        *_ts(),
        sa.CheckConstraint(
            _in("status", ["draft", "scheduled", "sending", "sent", "cancelled", "failed"]),
            name="ck_email_campaigns_status",
        ),
        sa.UniqueConstraint(S, "idempotency_key", name="uq_email_campaigns_idempotency"),
        _child_fk("email_campaigns", "list_id", "email_lists", ondelete="RESTRICT"),
    )
    op.create_index("ix_email_campaigns_scope_status", "email_campaigns", [S, W, "status"])

    _table(
        "email_messages",
        sa.Column("campaign_id", sa.Uuid(), nullable=False),
        sa.Column("contact_id", sa.Uuid(), nullable=False),
        sa.Column("status", sa.String(10), server_default="pending", nullable=False),
        sa.Column("skip_reason", sa.String(40)),
        sa.Column("provider_message_id", sa.String(300)),
        sa.Column("attempts", sa.Integer(), server_default="0", nullable=False),
        sa.Column("error_code", sa.String(60)),
        sa.Column("sent_at", sa.DateTime(timezone=True)),
        *_ts(),
        sa.CheckConstraint(
            _in("status", ["pending", "sending", "sent", "failed", "skipped"]),
            name="ck_email_messages_status",
        ),
        sa.UniqueConstraint("campaign_id", "contact_id", name="uq_email_messages_campaign_contact"),
        _child_fk("email_messages", "campaign_id", "email_campaigns"),
        _child_fk("email_messages", "contact_id", "contacts"),
    )
    op.create_index(
        "ix_email_messages_campaign_status", "email_messages", [S, "campaign_id", "status"]
    )
    op.create_index("ix_email_messages_provider", "email_messages", [S, "provider_message_id"])

    _table(
        "email_events",
        sa.Column("message_id", sa.Uuid(), nullable=False),
        sa.Column("type", sa.String(10), nullable=False),
        sa.Column("occurred_at", sa.DateTime(timezone=True), nullable=False),
        *_ts(updated=False),
        sa.CheckConstraint(
            _in("type", ["delivered", "bounce", "complaint", "open", "click"]),
            name="ck_email_events_type",
        ),
        sa.UniqueConstraint("message_id", "type", "occurred_at", name="uq_email_events_dedupe"),
        _child_fk("email_events", "message_id", "email_messages"),
    )

    _table(
        "email_imports",
        sa.Column("list_id", sa.Uuid(), nullable=False),
        sa.Column("attestation_text", sa.Text(), nullable=False),
        sa.Column("attested_by", sa.Uuid(), nullable=False),
        sa.Column("require_double_opt_in", sa.Boolean(), nullable=False),
        sa.Column("total", sa.Integer(), server_default="0", nullable=False),
        sa.Column("imported", sa.Integer(), server_default="0", nullable=False),
        sa.Column("duplicates", sa.Integer(), server_default="0", nullable=False),
        sa.Column("invalid", sa.Integer(), server_default="0", nullable=False),
        sa.Column("suppressed", sa.Integer(), server_default="0", nullable=False),
        sa.Column("idempotency_key", sa.String(160), nullable=False),
        *_ts(updated=False),
        sa.UniqueConstraint(S, "idempotency_key", name="uq_email_imports_idempotency"),
        _child_fk("email_imports", "list_id", "email_lists", ondelete="RESTRICT"),
    )

    _table(
        "leads",
        sa.Column("contact_id", sa.Uuid(), nullable=False),
        sa.Column("product_id", sa.Uuid()),
        sa.Column("stage", sa.String(10), server_default="new", nullable=False),
        sa.Column("score", sa.Integer(), server_default="0", nullable=False),
        sa.Column("score_explanation", postgresql.JSONB(), server_default="[]", nullable=False),
        sa.Column("notes", sa.Text()),
        sa.Column("owner_user_id", sa.Uuid()),
        sa.Column("version", sa.Integer(), server_default="1", nullable=False),
        sa.Column("idempotency_key", sa.String(160), nullable=False),
        *_ts(),
        sa.CheckConstraint(
            _in("stage", ["new", "qualified", "contacted", "won", "lost"]), name="ck_leads_stage"
        ),
        sa.CheckConstraint("score BETWEEN 0 AND 100", name="ck_leads_score"),
        sa.UniqueConstraint(S, "idempotency_key", name="uq_leads_idempotency"),
        _child_fk("leads", "contact_id", "contacts"),
        sa.ForeignKeyConstraint(["owner_user_id"], ["platform_users.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(
            [S, W, "product_id"],
            ["products.tenant_id", "products.workspace_id", "products.id"],
            name="fk_leads_product",
            ondelete="SET NULL (product_id)",
        ),
    )
    op.execute(
        "CREATE UNIQUE INDEX uq_leads_contact_product ON leads "
        f"(tenant_id, workspace_id, contact_id, coalesce(product_id, {ZERO}))"
    )

    # RLS and grants. Consents and suppressions are append-only for the runtime role.
    for table in TABLES:
        _policy(table, GRANTS.get(table, "SELECT, INSERT, UPDATE, DELETE"))
    # Erasure deletes the contact row; dependent rows follow through FK cascades, which run
    # with the owner's privileges, so the runtime role needs no DELETE on them.
    op.execute('GRANT DELETE ON "contacts" TO aura_runtime')
    # An import row is written before its contacts are processed, so only the result counters
    # may be updated afterwards; the attestation columns stay immutable.
    op.execute(
        'GRANT UPDATE ("total", "imported", "duplicates", "invalid", "suppressed") '
        'ON "email_imports" TO aura_runtime'
    )

    # Public endpoints resolve an unauthenticated token to its tenant through these
    # SECURITY DEFINER lookups; they return identifiers and configuration, never PII.
    for table in ("signup_forms", "email_tokens", "email_settings"):
        op.execute(
            f'CREATE POLICY "{table}_owner_lookup" ON "{table}" FOR SELECT TO CURRENT_USER '
            "USING (true)"
        )
    op.execute(
        """
        CREATE FUNCTION resolve_signup_form(p_token_hash text)
        RETURNS TABLE(form_id uuid, tenant_id uuid, workspace_id uuid, list_id uuid,
                      product_id uuid, purpose text, consent_texts jsonb,
                      current_consent_version text, allowed_origins jsonb)
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
        AS $$
            SELECT f.id, f.tenant_id, f.workspace_id, f.list_id, f.product_id, f.purpose,
                   f.consent_texts, f.current_consent_version, f.allowed_origins
            FROM signup_forms f WHERE f.token_hash = p_token_hash AND f.status = 'active'
        $$
        """
    )
    op.execute(
        """
        CREATE FUNCTION resolve_email_token(p_token_hash text)
        RETURNS TABLE(token_id uuid, tenant_id uuid, workspace_id uuid, purpose text,
                      contact_id uuid, consent_id uuid, form_id uuid, expires_at timestamptz,
                      used_at timestamptz)
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
        AS $$
            SELECT t.id, t.tenant_id, t.workspace_id, t.purpose, t.contact_id, t.consent_id,
                   t.form_id, t.expires_at, t.used_at
            FROM email_tokens t WHERE t.token_hash = p_token_hash
        $$
        """
    )
    op.execute(
        """
        CREATE FUNCTION resolve_email_webhook(p_token_hash text)
        RETURNS TABLE(tenant_id uuid, workspace_id uuid, webhook_secret_sealed text)
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
        AS $$
            SELECT s.tenant_id, s.workspace_id, s.webhook_secret_sealed
            FROM email_settings s WHERE s.webhook_token_hash = p_token_hash
        $$
        """
    )
    for signature in (
        "resolve_signup_form(text)",
        "resolve_email_token(text)",
        "resolve_email_webhook(text)",
    ):
        op.execute(f"REVOKE ALL ON FUNCTION {signature} FROM PUBLIC")
        op.execute(f"GRANT EXECUTE ON FUNCTION {signature} TO aura_runtime")

    # Entitlement: 5000 emails per billing period on the community plan.
    op.execute(
        "INSERT INTO entitlement_definitions (key, unit, description) "
        "VALUES ('emails.monthly', 'email', 'Emails sent per billing period') "
        "ON CONFLICT (key) DO NOTHING"
    )
    op.execute(
        "INSERT INTO plan_entitlements (plan_version_id, entitlement_key, enabled, limit_mode, "
        "limit_value) SELECT pv.id, 'emails.monthly', true, 'finite', 5000 FROM plan_versions pv "
        "JOIN plans p ON p.id = pv.plan_id WHERE p.code = 'community' "
        "ON CONFLICT (plan_version_id, entitlement_key) DO NOTHING"
    )


def downgrade() -> None:
    for signature in (
        "resolve_email_webhook(text)",
        "resolve_email_token(text)",
        "resolve_signup_form(text)",
    ):
        op.execute(f"DROP FUNCTION IF EXISTS {signature}")
    for table in reversed(TABLES):
        op.drop_table(table)
    op.execute("DELETE FROM plan_entitlements WHERE entitlement_key = 'emails.monthly'")
    op.execute("DELETE FROM entitlement_definitions WHERE key = 'emails.monthly'")
    op.execute("DROP INDEX IF EXISTS uq_products_tenant_workspace_id")
