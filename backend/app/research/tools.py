"""Research tools (read-only, allow-listed per profile). Registered into the shared tool table.

Fetching goes through the knowledge module's SSRF-guarded ``SafeFetcher`` and always honors
robots.txt; only the homepage and one same-site pricing/plans page of an *active* competitor
are read, with a delay between requests. Everything returned is untrusted data.
"""

import asyncio
import re
from collections.abc import Mapping
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID

from sqlalchemy import text

from app.agents.runtime import RunContext, RunError, ToolResult
from app.agents.tools import TOOLS
from app.core.tenancy import tenant_transaction
from app.knowledge.extract import ExtractionError, extract_by_content_type
from app.knowledge.safefetch import (
    FetchError,
    SafeFetcher,
    build_guarded_client,
    same_site,
)
from app.research.search import SearchError, SearchResult, build_search_provider

MAX_QUERIES = 3
MAX_PAGE_CHARS = 4000
MAX_COMPETITORS = 10
_PRICING_PATH = re.compile(r"pricing|plans|price", re.IGNORECASE)


def _provider(context: RunContext):
    services = context.services
    if "search_provider" in services:  # injected (tests); may be None = disabled
        return services["search_provider"]
    return build_search_provider(context.settings)


async def research_search(context: RunContext, args: Mapping[str, Any]) -> ToolResult:
    """Run up to three bounded queries. Disabled or failing search yields no results."""
    provider = _provider(context)
    queries = [str(q).strip() for q in (args.get("queries") or []) if str(q).strip()][:MAX_QUERIES]
    if provider is None:
        return ToolResult([], {"search": "disabled", "queries": len(queries)})
    results: list[dict[str, str]] = []
    seen: set[str] = set()
    failures = 0
    for query in queries:
        try:
            found: list[SearchResult] = await provider.search(
                query, limit=context.settings.research_search_max_results
            )
        except SearchError:
            failures += 1
            continue
        for item in found:
            if item.url in seen:
                continue
            seen.add(item.url)
            results.append(
                {"url": item.url, "title": item.title, "snippet": item.snippet, "query": query}
            )
    return ToolResult(
        results,
        {"search": "ok", "queries": len(queries), "results": len(results), "failures": failures},
    )


async def research_competitors(context: RunContext, args: Mapping[str, Any]) -> ToolResult:
    async with context.session_factory() as session:
        async with tenant_transaction(session, context.tenant_id, context.workspace_id):
            rows = (
                await session.execute(
                    text(
                        "SELECT id, name, website, notes FROM competitors WHERE tenant_id = :t "
                        "AND workspace_id = :w AND product_id = :p AND status = 'active' "
                        "ORDER BY created_at LIMIT :n"
                    ),
                    {
                        "t": context.tenant_id,
                        "w": context.workspace_id,
                        "p": context.product_id,
                        "n": MAX_COMPETITORS,
                    },
                )
            ).all()
    data = [
        {"id": str(r.id), "name": r.name, "website": r.website, "notes": r.notes or ""}
        for r in rows
    ]
    return ToolResult(data, {"competitors": len(data)})


def _pricing_link(links: list[str], website: str) -> str | None:
    for link in links:
        parts = urlsplit(link)
        if same_site(link, website) and _PRICING_PATH.search(parts.path or ""):
            return link
    return None


async def _read_page(
    fetcher: SafeFetcher, url: str, base: str
) -> tuple[dict[str, Any] | None, str | None, list[str]]:
    """Returns (page, skip_code, links). robots.txt is checked before every request."""
    try:
        if not await fetcher.robots_allows(url):
            return None, "robots_disallowed", []
        result = await fetcher.fetch(url)
        page, _version = extract_by_content_type(result.content_type, result.body, result.url)
    except FetchError as exc:
        return None, exc.code, []
    except ExtractionError as exc:
        return None, exc.code, []
    if page.noindex:
        return None, "noindex", []
    return (
        {
            "url": result.url,
            "title": page.title or "",
            "text": page.text[:MAX_PAGE_CHARS],
            "retrieved_at": datetime.now(UTC).isoformat(),
        },
        None,
        page.links if same_site(result.url, base) else [],
    )


async def research_fetch_competitor(context: RunContext, args: Mapping[str, Any]) -> ToolResult:
    try:
        competitor_id = UUID(str(args.get("competitor_id")))
    except ValueError as exc:
        raise RunError("invalid_competitor") from exc
    async with context.session_factory() as session:
        async with tenant_transaction(session, context.tenant_id, context.workspace_id):
            row = (
                await session.execute(
                    text(
                        "SELECT id, name, website FROM competitors WHERE id = :id "
                        "AND tenant_id = :t AND workspace_id = :w AND product_id = :p "
                        "AND status = 'active'"
                    ),
                    {
                        "id": competitor_id,
                        "t": context.tenant_id,
                        "w": context.workspace_id,
                        "p": context.product_id,
                    },
                )
            ).one_or_none()
    if row is None:
        raise RunError("competitor_not_found")

    settings = context.settings
    fetcher: SafeFetcher | None = context.services.get("fetcher")
    client = None
    if fetcher is None:
        client = build_guarded_client(settings.knowledge_fetch_timeout_seconds)
        fetcher = SafeFetcher(client, max_bytes=settings.knowledge_fetch_max_bytes)
    sleep = context.services.get("sleep") or asyncio.sleep
    pages: list[dict[str, Any]] = []
    skipped: list[str] = []
    try:
        home, skip, links = await _read_page(fetcher, row.website, row.website)
        if home:
            pages.append(home)
        if skip:
            skipped.append(f"homepage:{skip}")
        pricing = _pricing_link(links, row.website) if home else None
        if pricing and pricing != row.website:
            delay = max(settings.knowledge_fetch_delay_seconds, fetcher.crawl_delay(pricing) or 0)
            await sleep(min(delay, 10.0))
            page, skip, _ = await _read_page(fetcher, pricing, row.website)
            if page:
                pages.append(page)
            if skip:
                skipped.append(f"pricing:{skip}")
    finally:
        if client is not None:
            await client.aclose()
    return ToolResult(
        {
            "competitor_id": str(row.id),
            "name": row.name,
            "website": row.website,
            "pages": pages,
            "skipped": skipped,
        },
        {"competitor": str(row.id), "pages": len(pages), "skipped": len(skipped)},
    )


TOOLS.setdefault("research.search", research_search)
TOOLS.setdefault("research.competitors", research_competitors)
TOOLS.setdefault("research.fetch_competitor", research_fetch_competitor)
