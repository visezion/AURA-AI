"""Typed, allow-listed agent tools. Tools are read-only and tenant/workspace/product scoped."""

import importlib
import json
import re
import unicodedata
from collections.abc import Mapping
from typing import Any

from sqlalchemy import text

from app.agents.runtime import RunContext, RunError, ToolFunction, ToolResult
from app.core.tenancy import tenant_transaction

EVIDENCE_LIMIT = 8
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def fallback_sanitize(value: str, limit: int = 1500) -> str:
    """Minimal sanitizer used only when the knowledge module's helper is unavailable."""
    cleaned = _CONTROL.sub(" ", unicodedata.normalize("NFKC", value))
    return cleaned.replace("<<<", "<<").replace(">>>", ">>")[:limit]


def load_sanitizer():
    """Return the knowledge module's str -> str sanitizer (``sanitize_text``).

    ``sanitize_for_prompt`` takes a list of chunks and renders evidence blocks; it must never
    be used as a per-string sanitizer (it would be handed ``str`` and crash on real chunks).
    """
    try:
        module = importlib.import_module("app.knowledge.prompting")
        helper = getattr(module, "sanitize_text", None)
        if callable(helper):
            return helper
    except ImportError:
        pass
    return fallback_sanitize


async def product_profile(context: RunContext, args: Mapping[str, Any]) -> ToolResult:
    async with context.session_factory() as session:
        async with tenant_transaction(session, context.tenant_id, context.workspace_id):
            row = (
                await session.execute(
                    text(
                        "SELECT p.name, p.description, pp.website_url, pp.value_proposition, "
                        "pp.target_audiences, pp.tone, pp.languages FROM products p "
                        "LEFT JOIN product_profiles pp ON pp.product_id = p.id "
                        "AND pp.tenant_id = p.tenant_id AND pp.workspace_id = p.workspace_id "
                        "WHERE p.id = :product AND p.tenant_id = :t AND p.workspace_id = :w"
                    ),
                    {
                        "product": context.product_id,
                        "t": context.tenant_id,
                        "w": context.workspace_id,
                    },
                )
            ).one_or_none()
    if row is None:
        raise RunError("product_not_found")
    data = dict(row._mapping)
    for key in ("target_audiences", "languages"):
        value = data.get(key)
        data[key] = json.loads(value) if isinstance(value, str) else (value or [])
    return ToolResult(
        data,
        {
            "has_value_proposition": bool(data.get("value_proposition")),
            "has_tone": bool(data["tone"]),
        },
    )


async def knowledge_retrieve(context: RunContext, args: Mapping[str, Any]) -> ToolResult:
    """Retrieve evidence for the product. Unavailable retrieval yields no evidence (the agent
    then grounds on the profile only and marks claims unsupported) instead of failing."""
    retriever = context.services.get("retriever")
    if retriever is None:
        try:
            retriever = importlib.import_module("app.knowledge.retrieval").retrieve
        except (ImportError, AttributeError):
            return ToolResult([], {"retrieval": "unavailable", "chunks": 0})
    query = str(args.get("query", ""))[:500]
    try:
        async with context.session_factory() as session:
            chunks = await retriever(
                session,
                context.tenant_id,
                context.workspace_id,
                context.product_id,
                query,
                limit=EVIDENCE_LIMIT,
            )
    except Exception:
        return ToolResult([], {"retrieval": "error", "chunks": 0})
    chunks = list(chunks)[:EVIDENCE_LIMIT]
    return ToolResult(chunks, {"retrieval": "ok", "chunks": len(chunks)})


async def campaign_performance(context: RunContext, args: Mapping[str, Any]) -> ToolResult:
    """Aggregated publication metrics for the run's campaign (read-only, scoped)."""
    from app.campaigns.service import performance_for_agent

    return await performance_for_agent(context)


TOOLS: dict[str, ToolFunction] = {
    "product.profile": product_profile,
    "knowledge.retrieve": knowledge_retrieve,
    "campaign.performance": campaign_performance,
}
