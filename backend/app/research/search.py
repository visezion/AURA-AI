"""Search port for research. Results are untrusted data (titles/snippets of public web pages).

``SearchProvider`` is the only contract the agents depend on. The SearXNG adapter talks to a
self-hosted instance (``/search?format=json``); the base URL passes the same network policy as
AI provider hosts: private/loopback hosts are refused in ``cloud_saas`` unless explicitly
allowed (the internal compose service). Search is disabled by default; research then works
from knowledge sources and manually entered competitors only.
"""

import ipaddress
import logging
from collections.abc import Callable
from dataclasses import dataclass
from typing import Protocol
from urllib.parse import urlsplit

import httpx

from app.core.config import Settings
from app.gateway.netpolicy import BaseUrlError, validate_base_url
from app.knowledge.safefetch import (
    FetchError,
    Resolver,
    build_guarded_client,
    validate_url_syntax,
)

logger = logging.getLogger("aura.research")

MAX_QUERY_CHARS = 200
MAX_SNIPPET_CHARS = 500
MAX_TITLE_CHARS = 300
MAX_RESPONSE_BYTES = 1024 * 1024


class SearchError(Exception):
    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


@dataclass(frozen=True)
class SearchResult:
    url: str
    title: str
    snippet: str
    engine: str | None = None


class SearchProvider(Protocol):
    async def search(self, query: str, *, limit: int) -> list[SearchResult]: ...


def _clean(value: object, limit: int) -> str:
    return " ".join(str(value or "").split())[:limit]


def parse_searxng(payload: object, limit: int) -> list[SearchResult]:
    """Tolerant parse of a SearXNG JSON body; invalid or duplicate URLs are dropped."""
    rows = payload.get("results") if isinstance(payload, dict) else None
    if not isinstance(rows, list):
        return []
    results: list[SearchResult] = []
    seen: set[str] = set()
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("url"), str):
            continue
        url = row["url"].strip()
        try:
            validate_url_syntax(url)
        except FetchError:
            continue
        if url in seen:
            continue
        seen.add(url)
        engine = row.get("engine")
        results.append(
            SearchResult(
                url=url,
                title=_clean(row.get("title"), MAX_TITLE_CHARS),
                snippet=_clean(row.get("content"), MAX_SNIPPET_CHARS),
                engine=_clean(engine, 40) if isinstance(engine, str) else None,
            )
        )
        if len(results) >= limit:
            break
    return results


class SearxngProvider:
    def __init__(
        self,
        base_url: str,
        *,
        timeout_seconds: float,
        max_results: int,
        client: httpx.AsyncClient | None = None,
        allow_private: bool = False,
        resolver: Resolver | None = None,
    ) -> None:
        self._base_url = base_url.rstrip("/")
        self._max_results = max_results
        # The default client resolves the host at connect time, validates every address and
        # connects to the validated IP (no DNS-rebinding window). Private targets are allowed
        # only when the deployment opted in (research_private_search_allowed).
        self._client = client or build_guarded_client(
            timeout_seconds,
            *([resolver] if resolver else []),
            allow_private=allow_private,
            headers={},
        )

    async def search(self, query: str, *, limit: int) -> list[SearchResult]:
        query = " ".join(query.split())[:MAX_QUERY_CHARS]
        if not query:
            return []
        capped = max(1, min(limit, self._max_results))
        try:
            async with self._client.stream(
                "GET",
                f"{self._base_url}/search",
                params={"q": query, "format": "json", "safesearch": "1", "categories": "general"},
                headers={"Accept": "application/json"},
            ) as response:
                if response.status_code != 200:
                    raise SearchError(f"search_http_{response.status_code}")
                body = bytearray()
                async for part in response.aiter_bytes():
                    body.extend(part)
                    if len(body) > MAX_RESPONSE_BYTES:
                        raise SearchError("search_response_too_large")
            payload = httpx.Response(200, content=bytes(body)).json()
        except SearchError:
            raise
        except httpx.TimeoutException as exc:
            raise SearchError("search_timeout") from exc
        except (httpx.HTTPError, ValueError) as exc:
            raise SearchError("search_unavailable") from exc
        return parse_searxng(payload, capped)


class FakeSearchProvider:
    """Deterministic provider for tests: maps a lowercase query substring to results."""

    def __init__(self, results: dict[str, list[SearchResult]] | None = None) -> None:
        self._results = results or {}
        self.queries: list[str] = []

    async def search(self, query: str, *, limit: int) -> list[SearchResult]:
        self.queries.append(query)
        for needle, found in self._results.items():
            if needle in query.lower():
                return found[:limit]
        return []


def validate_search_url(settings: Settings, url: str) -> str:
    """Network policy for the SearXNG base URL (SSRF guard for operator-configured hosts)."""
    allow_private = settings.research_private_search_allowed
    host = (urlsplit(url).hostname or "").lower()
    try:
        ipaddress.ip_address(host)
        internal = False
    except ValueError:
        # single-label names (compose service "searxng") are internal when private is allowed
        internal = allow_private and "." not in host
    try:
        return validate_base_url(
            url,
            allow_private_hosts=allow_private,
            production=settings.environment == "production" and not internal,
        )
    except BaseUrlError as exc:
        raise SearchError("search_host_not_permitted") from exc


def build_search_provider(
    settings: Settings,
    *,
    client_factory: Callable[[], httpx.AsyncClient] | None = None,
    resolver: Resolver | None = None,
) -> SearchProvider | None:
    """Returns None when search is disabled or misconfigured (fail closed to 'no search')."""
    if settings.research_search_provider != "searxng" or not settings.research_searxng_url:
        return None
    try:
        base = validate_search_url(settings, settings.research_searxng_url)
    except SearchError:
        logger.warning("research search host rejected by network policy")
        return None
    return SearxngProvider(
        base,
        timeout_seconds=settings.research_search_timeout_seconds,
        max_results=settings.research_search_max_results,
        client=client_factory() if client_factory else None,
        allow_private=settings.research_private_search_allowed,
        resolver=resolver,
    )
