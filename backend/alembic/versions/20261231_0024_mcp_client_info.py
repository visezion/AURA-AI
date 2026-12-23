"""Record which MCP client last connected with each personal access token.

The console's Settings > Connections shows "Connected: Claude Code" or "Waiting for the first
connection" from these columns. Values come from the client's self-reported MCP ``clientInfo``
(untrusted, length-bounded, printable text only); they are informational, never used for access.
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "20261231_0024"
down_revision: str | None = "20261230_0023"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("access_tokens", sa.Column("last_client_name", sa.String(80)))
    op.add_column("access_tokens", sa.Column("last_client_version", sa.String(40)))
    op.add_column("access_tokens", sa.Column("last_client_at", sa.DateTime(timezone=True)))


def downgrade() -> None:
    op.drop_column("access_tokens", "last_client_at")
    op.drop_column("access_tokens", "last_client_version")
    op.drop_column("access_tokens", "last_client_name")
