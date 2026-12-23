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

## API credentials

Personal and service API keys are hashed at rest, shown once, scoped, expiring where possible and revocable. A prefix may identify the key record without being a secret. Keys bind to a tenant and optionally a workspace; they cannot acquire more permissions than their owner/grant.

## Webhooks

Outbound webhooks use versioned event envelopes, unique event IDs, timestamps, tenant-specific signing secrets, bounded retries and delivery logs. Secrets rotate with overlap. Receivers can deduplicate by event ID.

Inbound provider webhooks preserve raw bytes for signature verification, apply replay windows, record receipt idempotently, acknowledge promptly and process asynchronously. Handler logs exclude secrets and sensitive payload fields.

Connector, agent and workflow plugin interfaces will be versioned ports with capability manifests and conformance tests. Arbitrary in-process third-party code is not allowed in the initial SaaS profile.

