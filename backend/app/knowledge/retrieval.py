"""Hybrid grounded retrieval: PostgreSQL full-text rank fused with pgvector cosine similarity.

``retrieve`` is the stable API for other modules (agents, content generation). It runs under
the tenant/workspace context, is scoped to one product and never returns chunks of disabled
sources. The ``score`` is a reciprocal-rank-fusion value: comparable within one result list,
not across queries. Text is returned verbatim and is UNTRUSTED data: wrap it with
``app.knowledge.prompting.sanitize_for_prompt`` before it reaches a model.
"""

import logging
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.tenancy import tenant_transaction
from app.knowledge.prompting import sanitize_for_prompt

__all__ = ["RetrievedChunk", "retrieve", "sanitize_for_prompt"]

logger = logging.getLogger("aura.knowledge")

RRF_K = 60
CANDIDATES_PER_RANKER = 40
MAX_QUERY_CHARS = 1000
MAX_QUERY_TERMS = 32
EMBEDDING_DIMENSIONS = 768
_WORD = re.compile(r"\w+", re.UNICODE)

# An embedder turns the query into a vector, or returns None when none is available.
QueryEmbedder = Callable[[str], Awaitable[list[float] | None]]


@dataclass(frozen=True)
class RetrievedChunk:
    chunk_id: UUID
    source_id: UUID
    source_uri: str | None
    title: str | None
    text: str
    score: float


def build_tsquery(query: str) -> str | None:
    """OR-query of word tokens. Only ``\\w`` characters survive, so the string is safe input
    for ``to_tsquery`` (no operators can be injected)."""
    seen: list[str] = []
    for word in _WORD.findall(query[:MAX_QUERY_CHARS].lower()):
        word = word.replace("_", "")
        if len(word) > 1 and word not in seen:
            seen.append(word)
        if len(seen) >= MAX_QUERY_TERMS:
            break
    return " | ".join(seen) if seen else None


def vector_literal(vector: list[float] | tuple[float, ...]) -> str:
    return "[" + ",".join(f"{float(v):.7g}" for v in vector) + "]"


async def has_embedding_column(session: AsyncSession) -> bool:
    """Detect pgvector support at runtime (the column exists only when the extension did)."""
    row = await session.execute(
        text(
            "SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() "
            "AND table_name = 'knowledge_chunks' AND column_name = 'embedding'"
        )
    )
    return row.first() is not None


_SELECT = (
    "SELECT c.id, c.source_id, COALESCE(d.uri, s.uri) AS source_uri, "
    "COALESCE(d.title, s.title) AS title, c.text"
)
_FROM = (
    "FROM knowledge_chunks c "
    "JOIN knowledge_sources s ON s.id = c.source_id AND s.tenant_id = c.tenant_id "
    "AND s.workspace_id = c.workspace_id "
    "JOIN knowledge_documents d ON d.id = c.document_id AND d.tenant_id = c.tenant_id "
    "AND d.workspace_id = c.workspace_id "
)
_SCOPE = (
    "WHERE c.tenant_id = :tenant_id AND c.workspace_id = :workspace_id "
    "AND c.product_id = :product_id AND s.status <> 'disabled' "
)


async def retrieve(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    product_id: UUID,
    query: str,
    limit: int = 8,
    *,
    embedder: QueryEmbedder | None = None,
) -> list[RetrievedChunk]:
    """Top ``limit`` chunks for ``query`` in one product's knowledge base.

    ``embedder`` overrides query embedding (tests, custom providers). By default the AI Gateway
    ``embed`` operation is used when stored embeddings exist; any failure there degrades to
    full-text only rather than failing the request.
    """
    limit = max(1, min(int(limit), 50))
    tsquery = build_tsquery(query)
    params = {"tenant_id": tenant_id, "workspace_id": workspace_id, "product_id": product_id}

    async with tenant_transaction(session, tenant_id, workspace_id):
        vector_ready = await has_embedding_column(session)
        embedded_exists = False
        if vector_ready:
            embedded_exists = bool(
                (
                    await session.execute(
                        text(
                            "SELECT EXISTS (SELECT 1 FROM knowledge_chunks WHERE "
                            "tenant_id = :tenant_id AND workspace_id = :workspace_id "
                            "AND product_id = :product_id AND embedding IS NOT NULL)"
                        ),
                        params,
                    )
                ).scalar()
            )

    query_vector: list[float] | None = None
    if embedded_exists and query.strip():
        try:
            if embedder is not None:
                query_vector = await embedder(query[:MAX_QUERY_CHARS])
            else:
                query_vector = await _gateway_query_vector(
                    session, tenant_id, workspace_id, query[:MAX_QUERY_CHARS]
                )
        except Exception:
            logger.warning("query embedding unavailable; using full-text retrieval only")
            query_vector = None
        if query_vector is not None and len(query_vector) != EMBEDDING_DIMENSIONS:
            query_vector = None

    lexical: list = []
    semantic: list = []
    async with tenant_transaction(session, tenant_id, workspace_id):
        if tsquery:
            lexical = list(
                (
                    await session.execute(
                        text(
                            f"{_SELECT} {_FROM}, to_tsquery('simple', :tsq) AS tsq "  # noqa: S608
                            f"{_SCOPE} AND c.search_vector @@ tsq "
                            "ORDER BY ts_rank(c.search_vector, tsq) DESC, c.id "
                            "LIMIT :n"
                        ),
                        {**params, "tsq": tsquery, "n": CANDIDATES_PER_RANKER},
                    )
                ).all()
            )
        if query_vector is not None:
            semantic = list(
                (
                    await session.execute(
                        text(
                            f"{_SELECT} {_FROM} {_SCOPE} AND c.embedding IS NOT NULL "  # noqa: S608
                            "ORDER BY c.embedding <=> CAST(CAST(:vec AS text) AS vector), c.id "
                            "LIMIT :n"
                        ),
                        {**params, "vec": vector_literal(query_vector), "n": CANDIDATES_PER_RANKER},
                    )
                ).all()
            )
    return fuse([lexical, semantic], limit)


def fuse(rankings: list[list], limit: int) -> list[RetrievedChunk]:
    """Reciprocal-rank fusion over ordered result rows (best first)."""
    scores: dict[UUID, float] = {}
    rows: dict[UUID, object] = {}
    for ranking in rankings:
        for rank, row in enumerate(ranking, start=1):
            scores[row.id] = scores.get(row.id, 0.0) + 1.0 / (RRF_K + rank)
            rows.setdefault(row.id, row)
    ordered = sorted(scores, key=lambda chunk_id: (-scores[chunk_id], str(chunk_id)))[:limit]
    return [
        RetrievedChunk(
            chunk_id=chunk_id,
            source_id=rows[chunk_id].source_id,  # type: ignore[attr-defined]
            source_uri=rows[chunk_id].source_uri,  # type: ignore[attr-defined]
            title=rows[chunk_id].title,  # type: ignore[attr-defined]
            text=rows[chunk_id].text,  # type: ignore[attr-defined]
            score=round(scores[chunk_id], 6),
        )
        for chunk_id in ordered
    ]


async def _gateway_query_vector(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID, query: str
) -> list[float] | None:
    """Embed the query through the AI Gateway; None when no provider is eligible."""
    from app.gateway.contracts import GatewayError
    from app.knowledge.embedding import embed_texts

    try:
        result = await embed_texts(session, tenant_id, workspace_id, [query])
    except GatewayError:
        return None
    return list(result[0]) if result else None
