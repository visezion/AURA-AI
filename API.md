# API and Webhook Architecture

Status: Foundation contract; health and external-identity inspection routes exist
Last updated: 2026-12-22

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

## API credentials

Personal and service API keys are hashed at rest, shown once, scoped, expiring where possible and revocable. A prefix may identify the key record without being a secret. Keys bind to a tenant and optionally a workspace; they cannot acquire more permissions than their owner/grant.

## Webhooks

Outbound webhooks use versioned event envelopes, unique event IDs, timestamps, tenant-specific signing secrets, bounded retries and delivery logs. Secrets rotate with overlap. Receivers can deduplicate by event ID.

Inbound provider webhooks preserve raw bytes for signature verification, apply replay windows, record receipt idempotently, acknowledge promptly and process asynchronously. Handler logs exclude secrets and sensitive payload fields.

Connector, agent and workflow plugin interfaces will be versioned ports with capability manifests and conformance tests. Arbitrary in-process third-party code is not allowed in the initial SaaS profile.

