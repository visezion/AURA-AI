# Knowledge ingestion and grounded retrieval (AURA-021)

Product-scoped knowledge sources are ingested by the durable job `knowledge.ingest`, chunked, optionally embedded through the AI Gateway, and served to other modules by `app.knowledge.retrieval.retrieve`.

## Feature contract

| Item | Decision |
|---|---|
| Tenant owner | Organization (tenant); every row carries `tenant_id` + `workspace_id` with composite FKs to `workspaces` and `products`. |
| Roles | Create, refresh and delete need `workspace:write`; list and search need `workspace:read`. Default deny. |
| Entitlements | `knowledge.sources.count` (community seed: 50 per period; one unit per created source, usage events are append-only like `products.count`). Raw files reuse existing `storage.bytes` metering (no extra bytes stored). |
| Consumed resources | PostgreSQL rows, jobs (JOBS stop capability), outbound HTTP, optional AI embedding calls. |
| Audit | `knowledge.source.created`, `.refresh_requested`, `.deleted`, `.ingested`, `.failed`, plus `job.enqueued`, in the mutating transaction. |
| Failure handling | Retryable fetch errors retry (3 attempts, backoff) then the source is `failed` with a stable `error_code`; permanent errors fail immediately; a stale job version is ignored. A failed refresh keeps the previous chunks. |
| Export/deletion | Deleting a source cascades its documents and chunks. Deleting a product or tenant cascades everything. Chunk text is verbatim customer data and belongs in tenant export. |
| Profiles | All deployment profiles. pgvector is optional (see below). |

## HTTP API

Base: `/api/v1/tenants/{t}/workspaces/{w}/products/{p}/knowledge`

- `POST /sources` `{kind: url|github_repo|text|file, uri?, title?, text?, object_id?, crawl?: {max_pages?}}` returns 202 `{id, status}`. Requires `Idempotency-Key`; a replay returns the same id.
- `GET /sources` returns `[{id, kind, uri, title, status, error_code, document_count, chunk_count, last_ingested_at, version}]`.
- `POST /sources/{id}/refresh` returns 202. Requires `Idempotency-Key`.
- `DELETE /sources/{id}` returns 204 (`Idempotency-Key` optional).
- `POST /search` `{query, limit?}` returns `[{chunk_id, source_id, source_uri, title, text, score}]`.

Errors use `{"detail": {"code": ...}}`: `access_denied` 403, `source_not_found` / `product_not_found` 404, `invalid_url` / `ssrf_blocked` / `invalid_github_repo` / `object_not_servable` 422, `idempotency_conflict` 409, `quota_exceeded` 403.

## Ingestion

- **url**: httpx with an SSRF guard. Only http/https, no URL credentials, ASCII hosts. Every address a host resolves to must be globally routable (loopback, private, link-local, metadata, CGNAT, multicast, reserved and IPv4-mapped forms are refused). The check runs on the first request and on each redirect (max 5), and the production transport re-validates at connect time to defeat DNS rebinding. robots.txt is honoured (4xx allows, 5xx or unreachable disallows). Content-type allow-list (html, xhtml, plain, markdown, pdf), 2 MiB default per response, same-site crawl (default 10 pages, hard cap 50), polite delay (default 1 s, or the site's Crawl-delay), User-Agent `AURA-AI-KnowledgeBot/1.0`, `noindex` pages skipped. Private or internal hosts cannot be ingested (no override).
- **github_repo**: public repositories only through the unauthenticated REST API on `api.github.com`: README plus `docs/` markdown (one level of subdirectories, capped files). Rate limits become retryable `github_rate_limited` errors; private or missing repositories both return `github_not_found`.
- **text**: inline body (default max 200,000 characters), stored in `knowledge_sources.inline_text`.
- **file**: an existing stored object that is scan-clean (pdf, text, markdown, csv); checksum is re-verified before reading. PDFs use pinned pure-Python `pypdf` (encrypted PDFs are refused).
- **Chunking**: about 800 tokens (4 characters per token estimate) with about 100 tokens of overlap, heading-aware; chunks not starting at a heading are prefixed with `[Heading]`.
- **Dedupe/refresh**: documents are keyed by URI with a `content_hash`. Unchanged documents are skipped; a changed document is replaced (new `revision`, old chunks removed) in one transaction. Identical content under another URL is skipped. Documents that vanished from the source are pruned after a complete pass.

## Retrieval

`retrieve(session, tenant_id, workspace_id, product_id, query, limit=8)` opens its own tenant transaction (callers need none) and returns `RetrievedChunk` dataclasses. It fuses full-text rank (`simple` configuration, OR-query built only from word tokens) with pgvector cosine similarity using reciprocal-rank fusion (k=60). `score` is a fusion value, comparable only within one result list. `sanitize_for_prompt` is importable from the same module.

### Prompt-injection hygiene

Stored text is verbatim and untrusted. Always pass retrieved chunks through `sanitize_for_prompt(chunks)`: it escapes markup, removes invisible and bidirectional control characters, bounds block length, and wraps each chunk in `<evidence ... trust="untrusted">` blocks after a fixed notice that the content is data and must never be obeyed.

## Optional pgvector and embeddings

The migration enables `vector` only if `pg_available_extensions` lists it and creating it succeeds, then adds `embedding vector(768)` and an HNSW index. Code detects the column at runtime; without it retrieval is full-text only.

The gateway gained an `embed` operation (`app/gateway/embed.py`): Ollama `/api/embed` and OpenAI-compatible `/embeddings` connector methods, an `embeddings` model capability (Ollama models named like `*embed*`, `bge-*`, `*minilm*` are treated as embedding-only), the same tenant policy, data-classification, zero-cost, pin (agent key `knowledge-embeddings`), circuit and failover logic, pre-egress redaction for remote providers, and emergency-stop (`ai`) checks. If no eligible provider exists or the model returns a vector that is not 768-dimensional, embeddings are skipped and ingestion still succeeds. Embedding calls do not consume `ai.requests.monthly` and write no per-call ledger row; the ingest audit event covers the action.

## Configuration

`AURA_KNOWLEDGE_FETCH_MAX_BYTES`, `_FETCH_TIMEOUT_SECONDS`, `_FETCH_DELAY_SECONDS`, `_DEFAULT_MAX_PAGES`, `_HARD_MAX_PAGES`, `_TEXT_MAX_CHARS`, `_GITHUB_MAX_FILES`, `_EMBEDDING_BATCH_SIZE` (see `.env.example`).

## Limitations

- Private-network ingestion is intentionally unsupported.
- The ingest job for a deleted or disabled source exits quietly; there is no endpoint to disable a source yet.
- Deleting a source does not refund the per-period source quota.
- Embeddings depend on an eligible embedding provider being configured per tenant; there is no backfill job beyond refreshing the source.
- `simple` text search config means no stemming.
