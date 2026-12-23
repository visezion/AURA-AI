"""Security hardening: workspace suspension origin and expected object checksum.

* ``workspaces.suspended_by`` records who suspended a workspace. Platform tenant suspension
  stamps ``'platform'`` and platform reactivation restores only those workspaces, so a workspace
  suspended for another reason is never silently re-enabled.
* ``stored_objects.expected_sha256`` records the checksum the uploader declared at registration;
  completion refuses bytes that do not match it.
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "20261227_0019"
down_revision: str | None = "20261226_0018"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

SIGNATURE = (
    "admin_set_tenant_status(p_admin uuid, p_tenant uuid, p_status text, p_reason text, p_key text)"
)
HEADER = "LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp"

_BODY = """#variable_conflict use_column
DECLARE v_role text; v_new boolean;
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
            UPDATE workspaces SET status = 'suspended', suspended_by = 'platform',
                updated_at = now()
            WHERE tenant_id = p_tenant AND status = 'active';
        ELSE
            UPDATE workspaces SET status = 'active', suspended_by = NULL, updated_at = now()
            WHERE tenant_id = p_tenant AND status = 'suspended' AND suspended_by = 'platform';
        END IF;
    END IF;
    RETURN QUERY SELECT v_new;
END"""

_LEGACY_BODY = _BODY.replace(
    "SET status = 'suspended', suspended_by = 'platform',\n                updated_at = now()",
    "SET status = 'suspended', updated_at = now()",
).replace(
    "SET status = 'active', suspended_by = NULL, updated_at = now()\n"
    "            WHERE tenant_id = p_tenant AND status = 'suspended' "
    "AND suspended_by = 'platform';",
    "SET status = 'active', updated_at = now()\n"
    "            WHERE tenant_id = p_tenant AND status = 'suspended';",
)


def _install(body: str) -> None:
    op.execute(
        f"CREATE OR REPLACE FUNCTION {SIGNATURE} RETURNS TABLE(applied boolean) "
        f"{HEADER} AS $$\n{body}\n$$"
    )


def upgrade() -> None:
    op.add_column("workspaces", sa.Column("suspended_by", sa.String(20)))
    op.create_check_constraint(
        "ck_workspaces_suspended_by_valid",
        "workspaces",
        "suspended_by IS NULL OR suspended_by IN ('platform')",
    )
    # Workspaces of an already-suspended tenant were suspended by the platform operation.
    op.execute(
        "UPDATE workspaces w SET suspended_by = 'platform' FROM organizations o "
        "WHERE o.id = w.tenant_id AND o.status = 'suspended' AND w.status = 'suspended'"
    )
    op.add_column("stored_objects", sa.Column("expected_sha256", sa.String(64)))
    op.create_check_constraint(
        "ck_stored_objects_expected_sha256_hex",
        "stored_objects",
        "expected_sha256 IS NULL OR expected_sha256 ~ '^[0-9a-f]{64}$'",
    )
    _install(_BODY)


def downgrade() -> None:
    _install(_LEGACY_BODY)
    op.drop_constraint("ck_stored_objects_expected_sha256_hex", "stored_objects", type_="check")
    op.drop_column("stored_objects", "expected_sha256")
    op.drop_constraint("ck_workspaces_suspended_by_valid", "workspaces", type_="check")
    op.drop_column("workspaces", "suspended_by")
