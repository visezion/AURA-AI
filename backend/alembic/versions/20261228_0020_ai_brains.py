"""AI brains: provider presets/settings, ordered agent fallbacks and a monthly spend cap.

* ``ai_provider_configs.settings`` holds non-secret connector options (auth style, API version,
  token parameter name). Keys are allow-listed by the application; values are short strings.
* ``ai_provider_configs.preset_key`` records which catalog preset created the provider (display
  and model-limit lookup only; routing never trusts it).
* ``ai_agent_routes.fallbacks`` is the ordered list of fallback provider/model pairs for an agent
  assignment; the primary stays in ``provider_config_id``/``model``.
* ``ai_policy.monthly_spend_cap_usd`` caps estimated paid spend when zero-cost mode is off.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "20261228_0020"
down_revision: str | None = "20261227_0019"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "ai_provider_configs",
        sa.Column("settings", postgresql.JSONB(), server_default="{}", nullable=False),
    )
    op.add_column("ai_provider_configs", sa.Column("preset_key", sa.String(40)))
    op.create_check_constraint(
        "ck_ai_provider_configs_settings_object",
        "ai_provider_configs",
        "jsonb_typeof(settings) = 'object'",
    )
    op.add_column(
        "ai_agent_routes",
        sa.Column("fallbacks", postgresql.JSONB(), server_default="[]", nullable=False),
    )
    op.create_check_constraint(
        "ck_ai_agent_routes_fallbacks_array",
        "ai_agent_routes",
        "jsonb_typeof(fallbacks) = 'array'",
    )
    op.add_column("ai_policy", sa.Column("monthly_spend_cap_usd", sa.Numeric(14, 2)))
    op.create_check_constraint(
        "ck_ai_policy_spend_cap_positive",
        "ai_policy",
        "monthly_spend_cap_usd IS NULL OR monthly_spend_cap_usd > 0",
    )


def downgrade() -> None:
    op.drop_constraint("ck_ai_policy_spend_cap_positive", "ai_policy", type_="check")
    op.drop_column("ai_policy", "monthly_spend_cap_usd")
    op.drop_constraint("ck_ai_agent_routes_fallbacks_array", "ai_agent_routes", type_="check")
    op.drop_column("ai_agent_routes", "fallbacks")
    op.drop_constraint(
        "ck_ai_provider_configs_settings_object", "ai_provider_configs", type_="check"
    )
    op.drop_column("ai_provider_configs", "preset_key")
    op.drop_column("ai_provider_configs", "settings")
