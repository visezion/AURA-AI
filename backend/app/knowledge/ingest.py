# ruff: noqa: S608 - SQL fragments are module constants; all values are bound parameters
"""``knowledge.ingest`` job: fetch or read a source, extract, chunk, embed and store atomically.

The job carries only ``{source_id, version}``. Everything it reads is re-checked under the
tenant context. External content is untrusted data: it is extracted to text and indexed, never
interpreted. A refresh replaces each changed document (and its chunks) in a single transaction,
so retrieval never observes a half-written revision.
"""

import asyncio
import hashlib
import logging
import uuid
from collections import deque
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import AbstractAsyncContextManager, asynccontextmanager
from dataclasses import dataclass, field
from typing import Any
from uuid import UUID

import httpx
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.audit import write_audit_event
from app.core.config import Settings, get_settings
from app.core.jobs import JobContext, JobPermanentError, JobRetryableError, register_handler
from app.core.storage import StorageError, StoragePort, build_storage, validate_object_key
from app.core.tenancy import tenant_transaction
from app.gateway.contracts import ErrorKind, GatewayError
from app.gateway.embed import embed
from app.gateway.executor import GatewayRuntime
from app.knowledge.chunking import Chunk, chunk_text
from app.knowledge.embedding import EMBEDDING_DIMENSIONS, gateway_runtime
from app.knowledge.extract import (
    ExtractionError,
    SourceDocument,
    crawlable_links,
    extract_by_content_type,
    extract_plain,
)
from app.knowledge.github import fetch_github_repo
from app.knowledge.retrieval import has_embedding_column, vector_literal
from app.knowledge.safefetch import (
    FetchError,
    Resolver,
    SafeFetcher,
    build_guarded_client,
    default_resolver,
    normalize_page_url,
    same_site,
)

logger = logging.getLogger("aura.knowledge")

JOB_TYPE = "knowledge.ingest"
MAX_ATTEMPTS = 3
MAX_DOCUMENT_CHARS = 500_000
MAX_CHUNKS_PER_SOURCE = 3000
MAX_CRAWL_DELAY_SECONDS = 30.0
FILE_CONTENT_TYPES = frozenset(
    {"application/pdf", "text/plain", "text/markdown", "text/x-markdown", "text/csv"}
)


class IngestError(Exception):
    def __init__(self, code: str, *, retryable: bool = False) -> None:
        self.code = code
        self.retryable = retryable
        super().__init__(code)


@dataclass
class IngestDependencies:
    settings: Settings
    web_client_factory: Callable[[], httpx.AsyncClient]
    github_client_factory: Callable[[], httpx.AsyncClient]
    storage_factory: Callable[[], StoragePort]
    runtime_factory: Callable[[], AbstractAsyncContextManager[GatewayRuntime]]
    resolver: Resolver = default_resolver
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep


def default_dependencies() -> IngestDependencies:
    settings = get_settings()
    return IngestDependencies(
        settings=settings,
        web_client_factory=lambda: build_guarded_client(settings.knowledge_fetch_timeout_seconds),
        github_client_factory=lambda: httpx.AsyncClient(
            timeout=settings.knowledge_fetch_timeout_seconds, trust_env=False
        ),
        storage_factory=lambda: build_storage(settings),
        runtime_factory=lambda: gateway_runtime(settings),
    )


@dataclass
class _Stats:
    documents: int = 0
    unchanged: int = 0
    chunks: int = 0
    embedded: int = 0
    embedding_skipped: str | None = None
    hashes: set[str] = field(default_factory=set)


@dataclass
class _Embedder:
    """Best-effort embedding: any gateway problem disables it for the rest of the job."""

    session_factory: Any
    tenant_id: UUID
    workspace_id: UUID
    runtime: GatewayRuntime | None
    settings: Settings
    enabled: bool = False
    skipped_reason: str | None = None

    async def embed(self, texts: list[str]) -> list[list[float]] | None:
        if not self.enabled or self.runtime is None:
            return None
        vectors: list[list[float]] = []
        batch = self.settings.knowledge_embedding_batch_size
        try:
            for start in range(0, len(texts), batch):
                async with self.session_factory() as session:
                    result = await embed(
                        session,
                        self.tenant_id,
                        self.workspace_id,
                        texts[start : start + batch],
                        self.runtime,
                        self.settings,
                    )
                for vector in result.vectors:
                    if len(vector) != EMBEDDING_DIMENSIONS:
                        raise GatewayError(
                            ErrorKind.INVALID_REQUEST, "embedding_dimension_mismatch"
                        )
                    vectors.append(list(vector))
        except GatewayError as error:
            self.enabled = False
            self.skipped_reason = error.message
            return None
        return vectors


@asynccontextmanager
async def _tx(context: JobContext) -> AsyncIterator[AsyncSession]:
    async with context.session_factory() as session:
        async with tenant_transaction(session, context.tenant_id, context.workspace_id):
            yield session


# --------------------------------------------------------------------- collection


async def _crawl(source: Any, deps: IngestDependencies, max_pages: int) -> list[SourceDocument]:
    seed = normalize_page_url(source.uri)
    client = deps.web_client_factory()
    try:
        fetcher = SafeFetcher(
            client, max_bytes=deps.settings.knowledge_fetch_max_bytes, resolver=deps.resolver
        )
        queue: deque[str] = deque([seed])
        seen = {seed}
        documents: list[SourceDocument] = []
        first = True
        while queue and len(documents) < max_pages:
            url = queue.popleft()
            if not first:
                delay = max(
                    deps.settings.knowledge_fetch_delay_seconds, fetcher.crawl_delay(url) or 0.0
                )
                await deps.sleep(min(delay, MAX_CRAWL_DELAY_SECONDS))
            try:
                if not await fetcher.robots_allows(url):
                    if first:
                        raise IngestError("robots_disallowed")
                    continue
                result = await fetcher.fetch(url)
                if not same_site(result.url, seed):
                    if first:
                        raise IngestError("redirected_off_site")
                    continue
                page, extractor = extract_by_content_type(
                    result.content_type, result.body, result.url
                )
            except (FetchError, ExtractionError) as exc:
                if first:
                    raise
                logger.info("crawl page skipped", extra={"error_code": exc.code})
                continue
            finally:
                first = False
            if page.noindex or not page.text:
                continue
            final_url = normalize_page_url(result.url)
            if all(d.uri != final_url for d in documents):
                documents.append(
                    SourceDocument(final_url, page.title, page.text[:MAX_DOCUMENT_CHARS], extractor)
                )
            if extractor == "html-1":
                for link in crawlable_links(page.links):
                    normalized = normalize_page_url(link) if link.startswith("http") else None
                    if normalized and normalized not in seen and same_site(normalized, seed):
                        seen.add(normalized)
                        queue.append(normalized)
        return documents
    finally:
        await client.aclose()


async def _read_file(
    context: JobContext, source: Any, deps: IngestDependencies
) -> list[SourceDocument]:
    if source.object_id is None:
        raise IngestError("object_missing")
    async with _tx(context) as session:
        row = (
            await session.execute(
                text(
                    "SELECT object_key, content_type, sha256, scan_status, uploaded_at, "
                    "display_name FROM stored_objects WHERE id = :id AND tenant_id = :t "
                    "AND workspace_id = :w"
                ),
                {"id": source.object_id, "t": context.tenant_id, "w": context.workspace_id},
            )
        ).one_or_none()
    if row is None:
        raise IngestError("object_missing")
    if row.scan_status != "clean" or row.uploaded_at is None or not row.sha256:
        raise IngestError("object_not_servable")
    if row.content_type not in FILE_CONTENT_TYPES:
        raise IngestError("content_type_not_supported")
    try:
        key = validate_object_key(row.object_key, context.tenant_id, context.workspace_id)
        data = await deps.storage_factory().get(
            key, max_bytes=deps.settings.storage_max_object_bytes
        )
    except StorageError as exc:
        raise IngestError("object_unreadable", retryable=True) from exc
    if hashlib.sha256(data).hexdigest() != row.sha256:
        raise IngestError("checksum_mismatch")
    page, extractor = extract_by_content_type(row.content_type, data)
    title = source.title or row.display_name or page.title
    return [
        SourceDocument(
            f"object:{source.object_id}", title, page.text[:MAX_DOCUMENT_CHARS], extractor
        )
    ]


async def _collect(
    context: JobContext, source: Any, deps: IngestDependencies
) -> list[SourceDocument]:
    settings = deps.settings
    if source.kind == "url":
        requested = int(
            (source.crawl or {}).get("max_pages") or settings.knowledge_default_max_pages
        )
        return await _crawl(source, deps, max(1, min(requested, settings.knowledge_hard_max_pages)))
    if source.kind == "github_repo":
        client = deps.github_client_factory()
        try:
            return await fetch_github_repo(
                client, source.uri, max_files=settings.knowledge_github_max_files
            )
        finally:
            await client.aclose()
    if source.kind == "text":
        page = extract_plain(source.inline_text or "")
        return [
            SourceDocument(f"text:{source.id}", source.title or page.title, page.text, "text-1")
        ]
    if source.kind == "file":
        return await _read_file(context, source, deps)
    raise IngestError("unsupported_source_kind")


# --------------------------------------------------------------------- persistence


def _content_hash(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


async def _existing_documents(context: JobContext, source_id: UUID, vector_ready: bool) -> dict:
    embedded = (
        "EXISTS (SELECT 1 FROM knowledge_chunks c WHERE c.document_id = d.id "
        "AND c.embedding IS NOT NULL)"
        if vector_ready
        else "false"
    )
    async with _tx(context) as session:
        rows = (
            await session.execute(
                text(
                    f"SELECT d.id, d.uri, d.content_hash, d.revision, {embedded} AS embedded "
                    "FROM knowledge_documents d WHERE d.source_id = :s AND d.tenant_id = :t "
                    "AND d.workspace_id = :w"
                ),
                {"s": source_id, "t": context.tenant_id, "w": context.workspace_id},
            )
        ).all()
    return {row.uri: row for row in rows}


async def _replace_document(
    context: JobContext,
    source: Any,
    document: SourceDocument,
    content_hash: str,
    chunks: list[Chunk],
    vectors: list[list[float]] | None,
    vector_ready: bool,
) -> None:
    """Delete the previous revision (chunks cascade) and insert the new one atomically."""
    document_id = uuid.uuid4()
    scope = {"t": context.tenant_id, "w": context.workspace_id}
    async with _tx(context) as session:
        previous = (
            await session.execute(
                text(
                    "DELETE FROM knowledge_documents WHERE source_id = :s AND uri = :u "
                    "AND tenant_id = :t AND workspace_id = :w RETURNING revision"
                ),
                {"s": source.id, "u": document.uri, **scope},
            )
        ).one_or_none()
        await session.execute(
            text(
                "INSERT INTO knowledge_documents (id, tenant_id, workspace_id, source_id, uri, "
                "title, content_hash, revision, extractor_version) VALUES (:id, :t, :w, :s, "
                ":u, :title, :hash, :revision, :extractor)"
            ),
            {
                "id": document_id, "s": source.id, "u": document.uri[:2048],
                "title": (document.title or None) and document.title[:300],
                "hash": content_hash, "revision": (previous.revision + 1) if previous else 1,
                "extractor": document.extractor_version, **scope,
            },
        )  # fmt: skip
        if chunks:
            embedding_sql = ", embedding" if vector_ready else ""
            embedding_value = ", CAST(CAST(:embedding AS text) AS vector)" if vector_ready else ""
            rows = [
                {
                    "id": uuid.uuid4(), "p": source.product_id, "s": source.id,
                    "d": document_id, "o": chunk.ordinal, "text": chunk.text,
                    "n": chunk.token_estimate,
                    **({"embedding": vector_literal(vectors[i]) if vectors else None}
                       if vector_ready else {}),
                    **scope,
                }
                for i, chunk in enumerate(chunks)
            ]  # fmt: skip
            await session.execute(
                text(
                    "INSERT INTO knowledge_chunks (id, tenant_id, workspace_id, product_id, "
                    f"source_id, document_id, ordinal, text, token_estimate{embedding_sql}) "
                    "VALUES (:id, :t, :w, :p, :s, :d, :o, :text, :n"
                    f"{embedding_value})"
                ),
                rows,
            )


async def _set_status(
    context: JobContext,
    source: Any,
    status: str,
    error_code: str | None,
    *,
    checksum: str | None = None,
    ingested: bool = False,
    audit_action: str | None = None,
) -> None:
    async with _tx(context) as session:
        await session.execute(
            text(
                "UPDATE knowledge_sources SET status = :status, error_code = :code, "
                "checksum = COALESCE(:checksum, checksum), "
                "last_ingested_at = CASE WHEN CAST(:ingested AS boolean) THEN now() "
                "ELSE last_ingested_at END, "
                "updated_at = now() WHERE id = :id AND tenant_id = :t AND workspace_id = :w "
                "AND version = :version"
            ),
            {
                "status": status, "code": error_code, "checksum": checksum,
                "ingested": ingested, "id": source.id, "version": source.version,
                "t": context.tenant_id, "w": context.workspace_id,
            },
        )  # fmt: skip
        if audit_action:
            await write_audit_event(
                session,
                tenant_id=context.tenant_id,
                workspace_id=context.workspace_id,
                actor_user_id=source.updated_by,
                action=audit_action,
                resource_type="knowledge_source",
                resource_id=source.id,
                idempotency_key=f"{audit_action}:{source.id}:{source.version}",
            )


# --------------------------------------------------------------------- orchestration


async def run_ingest(context: JobContext, deps: IngestDependencies | None = None) -> _Stats | None:
    deps = deps or default_dependencies()
    try:
        source_id = UUID(str(context.payload["source_id"]))
        version = int(context.payload["version"])
    except (KeyError, ValueError, TypeError) as exc:
        raise JobPermanentError("invalid_payload") from exc

    async with _tx(context) as session:
        source = (
            await session.execute(
                text(
                    "SELECT id, product_id, kind, uri, title, inline_text, object_id, crawl, "
                    "status, version, updated_by FROM knowledge_sources WHERE id = :id "
                    "AND tenant_id = :t AND workspace_id = :w"
                ),
                {"id": source_id, "t": context.tenant_id, "w": context.workspace_id},
            )
        ).one_or_none()
    if source is None or source.version != version or source.status == "disabled":
        return None  # deleted, superseded by a newer refresh, or disabled

    await _set_status(context, source, "ingesting", None)
    stats = _Stats()
    try:
        stats = await _ingest(context, source, deps)
    except (FetchError, IngestError, ExtractionError) as exc:
        retryable = bool(getattr(exc, "retryable", False))
        if retryable and context.attempt < MAX_ATTEMPTS:
            await _set_status(context, source, "queued", exc.code)
            raise JobRetryableError(exc.code) from exc
        await _set_status(
            context, source, "failed", exc.code, audit_action="knowledge.source.failed"
        )
        raise JobPermanentError(exc.code) from exc
    except Exception:
        if context.attempt < MAX_ATTEMPTS:
            await _set_status(context, source, "queued", "ingest_error")
            raise
        await _set_status(
            context, source, "failed", "ingest_error", audit_action="knowledge.source.failed"
        )
        raise
    logger.info(
        "knowledge source ingested",
        extra={
            "source_id": str(source.id), "documents": stats.documents, "chunks": stats.chunks,
            "embedded": stats.embedded, "embedding_skipped": stats.embedding_skipped,
        },
    )  # fmt: skip
    return stats


async def _ingest(context: JobContext, source: Any, deps: IngestDependencies) -> _Stats:
    documents = await _collect(context, source, deps)
    documents = [d for d in documents if d.text.strip()]
    if not documents:
        raise IngestError("no_content")

    async with _tx(context) as session:
        vector_ready = await has_embedding_column(session)
    existing = await _existing_documents(context, source.id, vector_ready)

    stats = _Stats()
    runtime_cm = deps.runtime_factory() if vector_ready else None
    runtime = await runtime_cm.__aenter__() if runtime_cm else None
    embedder = _Embedder(
        context.session_factory, context.tenant_id, context.workspace_id, runtime,
        deps.settings, enabled=vector_ready,
    )  # fmt: skip
    try:
        for document in documents:
            if await context.is_cancelled():
                raise IngestError("cancelled")
            content_hash = _content_hash(document.text)
            if content_hash in stats.hashes:
                continue  # identical content under another URL
            stats.hashes.add(content_hash)
            previous = existing.get(document.uri)
            if (
                previous is not None
                and previous.content_hash == content_hash
                and (previous.embedded or not embedder.enabled)
            ):
                stats.unchanged += 1
                stats.documents += 1
                continue
            if stats.chunks >= MAX_CHUNKS_PER_SOURCE:
                break
            chunks = chunk_text(document.text)[: MAX_CHUNKS_PER_SOURCE - stats.chunks]
            vectors = await embedder.embed([c.text for c in chunks]) if vector_ready else None
            await _replace_document(
                context, source, document, content_hash, chunks, vectors, vector_ready
            )
            stats.documents += 1
            stats.chunks += len(chunks)
            stats.embedded += len(vectors) if vectors else 0
        stats.embedding_skipped = embedder.skipped_reason if vector_ready else "pgvector_missing"
    finally:
        if runtime_cm is not None:
            await runtime_cm.__aexit__(None, None, None)

    # Prune documents that disappeared from the source (only after a complete pass).
    kept = {d.uri for d in documents}
    stale = [row.id for uri, row in existing.items() if uri not in kept]
    if stale:
        async with _tx(context) as session:
            for document_id in stale:
                await session.execute(
                    text(
                        "DELETE FROM knowledge_documents WHERE id = :id AND tenant_id = :t "
                        "AND workspace_id = :w"
                    ),
                    {"id": document_id, "t": context.tenant_id, "w": context.workspace_id},
                )

    checksum = _content_hash("\n".join(sorted(stats.hashes)))
    await _set_status(
        context, source, "ready", None, checksum=checksum, ingested=True,
        audit_action="knowledge.source.ingested",
    )  # fmt: skip
    return stats


@register_handler(JOB_TYPE, max_attempts=MAX_ATTEMPTS)
async def handle_ingest(context: JobContext) -> None:
    await run_ingest(context)
