# API and Webhook Architecture

Status: Foundation contract; health, identity and product-registration routes verified
Last updated: 2026-12-23

## REST conventions

- Public application APIs are rooted at `/api/v1`; incompatible changes require a new major path.
- Authentication identifies a user or scoped machine principal. Authorization resolves tenant/workspace context server-side.
- Tenant identifiers in routes are references to validate, never proof of access.
- Mutations support idempotency keys where retries can duplicate effects.
- Pagination is cursor-based for unbounded collections.
- Errors use stable machine codes, correlation IDs and non-sensitive details.
- Rate-limit and entitlement denials are distinct and observable.
- OpenAPI documents schemas and scopes, but generated documentation is not an authorization layer.

`GET /api/v1/identity/me` requires a valid configured OIDC bearer token and returns verified identity claims only. It does not return or infer AURA roles, permissions, memberships or tenant context.

## AURA-007 product-registration contract

The first product mutation is `POST /api/v1/tenants/{tenant_id}/workspaces/{workspace_id}/products`. Its implementation contract is:

- **Tenant owner:** the organization is the tenant owner; every product also carries its owning workspace. Route identifiers are validated references, never authorization.
- **Roles:** owner, admin and operator memberships may register products through `workspace:write`; viewer and absent/cross-tenant memberships are denied without resource disclosure.
- **Entitlement:** registration consumes one `products.count` unit. Missing, disabled, inactive, unknown-billing or exhausted entitlement state fails closed.
- **Resources and metering:** the initial slice creates one PostgreSQL product row, one same-transaction audit event and one committed usage event. It creates no cache, object, queue, search or external-provider resource.
- **Audit:** successful registration records actor, tenant, workspace, action, resource identifier and request idempotency key. Audit payloads contain no credentials or untrusted executable content.
- **Failure and retries:** an API idempotency key is mandatory. Authorization and entitlement denials are stable and non-sensitive; quota reservation is replay-safe and bounded by expiry; duplicate retries return the original product and complete any pending reservation commit.
- **Export and deletion:** products are included in future tenant/workspace exports. Tenant deletion cascades the relational record; a product deletion endpoint is outside this slice and must use audited archival/deletion policy when added.
- **Deployment profiles:** the route is available in cloud SaaS, self-hosted and private-enterprise profiles when OIDC, membership and `products.count` entitlement data are configured. It requires no commercial service.

The contract and its live PostgreSQL implementation are verified in GitHub Actions run `51270758451`.

## AURA-017 browser product mutation extension

The browser session remains tied to an OIDC identity without an implicit tenant. Product creation uses the existing tenant/workspace route, `workspace:write` permission and `products.count` entitlement. The same database product, usage and audit records are created. A browser session mutation additionally requires a session-specific CSRF token and an allowed Origin; bearer API clients retain bearer authentication. Invalid or expired sessions and mismatched CSRF tokens deny before any database mutation. Sessions expire or are removed on logout; they are not tenant export data. The extension is available in every configured deployment profile without a paid dependency.

## AURA-018 workspace discovery and product listing

Workspace discovery returns only active memberships for the verified OIDC identity and active organization/workspace records. All roles can discover their own scopes; no entitlement unit or persistent resource is consumed. Product listing requires `workspace:read`, tenant/workspace scope, forced RLS and a bounded page size. Reads do not append a business audit event; access denials remain opaque. The records participate in existing tenant export/deletion semantics and the routes are available in all deployment profiles. These read-only routes do not retry external actions or invoke providers.

### AURA-018 lifecycle contract (organization, workspace, membership, product)

All routes are under `/api/v1`, JSON, authenticated by bearer token or browser session (shared `request_identity` dependency; session mutations require an allowed Origin and `X-CSRF-Token`, safe GETs do not). Errors use `{"detail": {"code": "..."}}`. Creates require an `Idempotency-Key` header (replay returns 200 with the original result; a different payload returns 409 `idempotency_conflict`). Updates carry the record `version`; a stale version returns 409 `version_conflict`. Authorization failures and records of other tenants return the same opaque 403 `access_denied` / 404 `not_found`.

| Route | Permission | Notes |
| --- | --- | --- |
| `POST /organizations` {name, slug, workspace_name} | authenticated identity | 201 {tenant_id, tenant_name, workspace_id, workspace_name, membership_role="owner"}. Allowed when `AURA_PUBLIC_REGISTRATION_ENABLED`, or for an identity without memberships when `AURA_BOOTSTRAP_ALLOWED=true` on self_hosted/private_enterprise; else 403 `registration_disabled`. Assigns `AURA_DEFAULT_PLAN_CODE` (409 `default_plan_unavailable`; seed with `python -m app.cli bootstrap-plan`). 409 `slug_taken`, 403 `identity_email_required`. |
| `GET/POST /tenants/{t}/workspaces` | workspace:read / workspace:manage | POST {name, slug} consumes `workspaces.count`; GET returns {id, name, slug, status, version}. |
| `PATCH /tenants/{t}/workspaces/{w}`, `POST .../archive`, `POST .../restore` | workspace:manage | {name?, version}; archived workspaces deny membership-scoped writes; restore re-checks `workspaces.count`. |
| `GET /tenants/{t}/members`, `PATCH .../members/{id}` {role, version}, `DELETE .../members/{id}` | membership:manage | Rows add `version`. Last active owner cannot be demoted/removed (409 `last_owner`); only owners may grant, change or remove owners. |
| `POST/GET /tenants/{t}/invitations`, `DELETE .../invitations/{id}` | membership:manage | 201 {invitation_id, expires_at, accept_token}; the token is shown once, only its SHA-256 is stored, 7-day expiry; an idempotent replay returns `accept_token: null`. 409 `invitation_exists`. |
| `POST /invitations/accept` {token} | authenticated identity | Atomic single use, consumes `members.count` (once per person per tenant); 410 `invitation_invalid` for unknown, expired, revoked or used tokens; 409 `already_member`. |
| `GET /tenants/{t}/workspaces/{w}/products?status=active|archived|all&limit=&cursor=` | workspace:read | {items, next_cursor}; keyset cursor; `/catalog/.../products` remains a backward-compatible alias. |
| `GET/PATCH .../products/{id}`, `POST .../archive`, `POST .../restore` | read / workspace:write | PATCH {name?, description?, version}. Archive does not release `products.count` (usage events are append-only); restore re-checks the entitlement against active products. 409 `product_archived` for edits to archived products. |
| `PUT .../products/{id}/profile` {website_url, value_proposition, target_audiences[], tone, languages[], version} | workspace:write | `version` is 0 for the first save; returned as `profile` by the product detail route. Profile text is untrusted data for later agent grounding. |
| `GET /tenants/{t}/export` | tenant:export (owner only) | JSON bundle: organization, workspaces, members (no secrets), invitations (no tokens/hashes), products, profiles, audit metadata (max 10000 events). Records a `tenant.exported` audit event; `Cache-Control: no-store`. |

Every mutation writes an audit event in the same transaction. Contract verified by `backend/tests/integration/test_postgres_lifecycle.py` (runs in CI with PostgreSQL).

## API credentials

Personal and service API keys are hashed at rest, shown once, scoped, expiring where possible and revocable. A prefix may identify the key record without being a secret. Keys bind to a tenant and optionally a workspace; they cannot acquire more permissions than their owner/grant.

### Personal access tokens (workspace API and MCP)

`POST|GET /tenants/{t}/workspaces/{w}/access-tokens`, `DELETE .../access-tokens/{id}` (browser session only; a token can never manage tokens). Create `{name, role: viewer|operator|admin, scopes[], expires_in_days 1-365}` returns the `aura_pat_...` secret exactly once (`Cache-Control: no-store`). Role is capped at the creator's role; viewer tokens may only hold read scopes; 25 active tokens per user per workspace. `Authorization: Bearer aura_pat_...` is accepted on an allow-listed set of workspace routes only (default deny; see `app/core/access_tokens.py`) and on `POST /mcp`. Error codes: 401 `invalid_access_token|access_token_revoked|access_token_expired`, 403 `token_route_denied|token_scope_denied`, 429 `rate_limited`. `POST /tenants/{t}/workspaces/{w}/products/{p}/content/external-draft` stores externally authored text as a draft with `external_agent:<token name>` provenance. See [docs/MCP.md](docs/MCP.md).

### Agent runs, audit trail and workspace health

All under `/tenants/{t}/workspaces/{w}`; lists use `X-Next-Cursor` keyset pagination.

- `GET agent-runs?agent_key&status&product_id&since&limit&cursor` (viewer+; access tokens with read scope) lists runs newest first with produced `asset_ids`. `GET agent-run-stats?days` returns per-agent counts. `GET agent-runs/{id}` is unchanged.
- `GET audit-events?scope=workspace|tenant&action=<prefix>&q&actor_user_id&resource_type&resource_id&from&to` (admin/owner, never tokens) returns events with actor name/email (members only) and `via_token_id/via_token_name`. `GET audit-events/export` returns CSV (max 10,000 rows, formula-leading cells prefixed with `'`) and records `audit.exported`.
- `GET|PUT audit-retention` (read: admin/owner; write: owner). `{retention_days: 90-3650|null, expected_version}`; null keeps forever (default). Writes record `audit.retention_changed`. A beat task purges expired events through a narrow SECURITY DEFINER function and records `audit.retention_purged`; `audit.retention_*` evidence is never purged.
- `GET health` (operator+) returns emergency stops, dependency readiness, AI providers with 24h uptime and recent check history, channel status, job counts by state, recent failed jobs (no payloads) and the 24h agent-run failure rate. Providers are also probed on a schedule (`AURA_AI_HEALTH_PROBE_*`), health endpoint only, no generation.

## Webhooks

Outbound webhooks use versioned event envelopes, unique event IDs, timestamps, tenant-specific signing secrets, bounded retries and delivery logs. Secrets rotate with overlap. Receivers can deduplicate by event ID.

Inbound provider webhooks preserve raw bytes for signature verification, apply replay windows, record receipt idempotently, acknowledge promptly and process asynchronously. Handler logs exclude secrets and sensitive payload fields.

Connector, agent and workflow plugin interfaces will be versioned ports with capability manifests and conformance tests. Arbitrary in-process third-party code is not allowed in the initial SaaS profile.

