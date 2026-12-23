"""Knowledge ingestion and grounded retrieval: sources, document revisions and chunks."""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "20261225_0011"
down_revision: str | None = "20261224_0010"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TENANT_EXPRESSION = "NULLIF(current_setting('aura.tenant_id', true), '')::uuid"
TABLES = ("knowledge_sources", "knowledge_documents", "knowledge_chunks")

# pgvector is optional: the column and index exist only when the extension can be created.
# Self-hosters without it keep working with full-text retrieval.
PGVECTOR_BLOCK = """
DO $do$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
        BEGIN
            CREATE EXTENSION IF NOT EXISTS vector;
        EXCEPTION WHEN OTHERS THEN
            RAISE NOTICE 'pgvector could not be enabled; retrieval stays full-text only';
        END;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
        ALTER TABLE knowledge_chunks ADD COLUMN embedding vector(768);
        CREATE INDEX ix_knowledge_chunks_embedding ON knowledge_chunks
            USING hnsw (embedding vector_cosine_ops);
    END IF;
END
$do$
"""


def _timestamps() -> list[sa.Column]:
    return [
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
    ]


def _created_at() -> sa.Column:
    return sa.Column(
        "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
    )


def _rls(table: str) -> None:
    predicate = f"tenant_id = {TENANT_EXPRESSION}"
    op.execute(f'ALTER TABLE "{table}" ENABLE ROW LEVEL SECURITY')
    op.execute(f'ALTER TABLE "{table}" FORCE ROW LEVEL SECURITY')
    op.execute(
        f'CREATE POLICY "{table}_tenant_isolation" ON "{table}" '
        f"FOR ALL TO aura_runtime USING ({predicate}) WITH CHECK ({predicate})"
    )
    op.execute(f'GRANT SELECT, INSERT, UPDATE, DELETE ON "{table}" TO aura_runtime')


def upgrade() -> None:
    op.create_table(
        "knowledge_sources",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
        sa.Column("product_id", sa.Uuid(), nullable=False),
        sa.Column("kind", sa.String(16), nullable=False),
        sa.Column("uri", sa.String(2048), nullable=True),
        sa.Column("title", sa.String(300), nullable=True),
        sa.Column("inline_text", sa.Text(), nullable=True),
        sa.Column("object_id", sa.Uuid(), nullable=True),
        sa.Column("crawl", postgresql.JSONB(), server_default="{}", nullable=False),
        sa.Column("status", sa.String(16), server_default="queued", nullable=False),
        sa.Column("error_code", sa.String(80), nullable=True),
        sa.Column("checksum", sa.String(64), nullable=True),
        sa.Column("last_ingested_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("version", sa.BigInteger(), server_default="1", nullable=False),
        sa.Column("idempotency_key", sa.String(160), nullable=False),
        sa.Column("created_by", sa.Uuid(), nullable=False),
        sa.Column("updated_by", sa.Uuid(), nullable=False),
        *_timestamps(),
        sa.CheckConstraint(
            "kind IN ('url', 'github_repo', 'text', 'file')", name="ck_knowledge_sources_kind"
        ),
        sa.CheckConstraint(
            "status IN ('queued', 'ingesting', 'ready', 'failed', 'disabled')",
            name="ck_knowledge_sources_status",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id"],
            ["workspaces.tenant_id", "workspaces.id"],
            name="fk_knowledge_sources_tenant_workspace",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id", "product_id"],
            ["products.tenant_id", "products.workspace_id", "products.id"],
            name="fk_knowledge_sources_product_scope",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["object_id"],
            ["stored_objects.id"],
            name="fk_knowledge_sources_object",
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(["created_by"], ["platform_users.id"], ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(["updated_by"], ["platform_users.id"], ondelete="RESTRICT"),
        sa.PrimaryKeyConstraint("id", name="pk_knowledge_sources"),
        sa.UniqueConstraint(
            "tenant_id", "workspace_id", "id", name="uq_knowledge_sources_scope_id"
        ),
        sa.UniqueConstraint(
            "tenant_id", "idempotency_key", name="uq_knowledge_sources_tenant_idempotency"
        ),
    )
    op.create_index(
        "ix_knowledge_sources_product",
        "knowledge_sources",
        ["tenant_id", "workspace_id", "product_id", "created_at"],
    )

    op.create_table(
        "knowledge_documents",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
        sa.Column("source_id", sa.Uuid(), nullable=False),
        sa.Column("uri", sa.String(2048), nullable=False),
        sa.Column("title", sa.String(300), nullable=True),
        sa.Column("content_hash", sa.String(64), nullable=False),
        sa.Column("revision", sa.Integer(), server_default="1", nullable=False),
        sa.Column("extractor_version", sa.String(40), nullable=False),
        sa.Column(
            "fetched_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        _created_at(),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id", "source_id"],
            [
                "knowledge_sources.tenant_id",
                "knowledge_sources.workspace_id",
                "knowledge_sources.id",
            ],
            name="fk_knowledge_documents_source_scope",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_knowledge_documents"),
        sa.UniqueConstraint(
            "tenant_id", "workspace_id", "id", name="uq_knowledge_documents_scope_id"
        ),
        sa.UniqueConstraint("tenant_id", "source_id", "uri", name="uq_knowledge_documents_uri"),
    )
    op.create_index("ix_knowledge_documents_source", "knowledge_documents", ["source_id"])

    op.create_table(
        "knowledge_chunks",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
        sa.Column("product_id", sa.Uuid(), nullable=False),
        sa.Column("source_id", sa.Uuid(), nullable=False),
        sa.Column("document_id", sa.Uuid(), nullable=False),
        sa.Column("ordinal", sa.Integer(), nullable=False),
        sa.Column("text", sa.Text(), nullable=False),
        sa.Column("token_estimate", sa.Integer(), nullable=False),
        sa.Column(
            "search_vector",
            postgresql.TSVECTOR(),
            sa.Computed("to_tsvector('simple'::regconfig, \"text\")", persisted=True),
            nullable=False,
        ),
        _created_at(),
        sa.CheckConstraint('char_length("text") <= 20000', name="ck_knowledge_chunks_size"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id", "document_id"],
            [
                "knowledge_documents.tenant_id",
                "knowledge_documents.workspace_id",
                "knowledge_documents.id",
            ],
            name="fk_knowledge_chunks_document_scope",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workspace_id", "source_id"],
            [
                "knowledge_sources.tenant_id",
                "knowledge_sources.workspace_id",
                "knowledge_sources.id",
            ],
            name="fk_knowledge_chunks_source_scope",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_knowledge_chunks"),
        sa.UniqueConstraint("document_id", "ordinal", name="uq_knowledge_chunks_ordinal"),
    )
    op.create_index(
        "ix_knowledge_chunks_scope_product",
        "knowledge_chunks",
        ["tenant_id", "workspace_id", "product_id"],
    )
    op.create_index("ix_knowledge_chunks_source", "knowledge_chunks", ["source_id"])
    op.create_index(
        "ix_knowledge_chunks_search",
        "knowledge_chunks",
        ["search_vector"],
        postgresql_using="gin",
    )

    for table in TABLES:
        _rls(table)
    op.execute(PGVECTOR_BLOCK)


def downgrade() -> None:
    for table in reversed(TABLES):
        op.drop_table(table)
