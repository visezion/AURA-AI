# Tenancy Architecture

Status: Initial tenant database-isolation foundation verified in CI
Last updated: 2026-12-22

## Ownership hierarchy

`Platform -> Organization (tenant) -> Workspace -> tenant-owned resources`

An organization is the billing, isolation and legal-customer boundary. A workspace is an operational subdivision within exactly one organization. Products, brands, agents, campaigns, content, integrations, knowledge, leads, metrics and workflow runs belong to a workspace and carry the owning `tenant_id` directly for enforceable filtering and indexing.

Platform records such as global plan definitions and feature-flag definitions are explicitly marked platform-owned. There is no implicit "no tenant means global" rule for business data.

## Shared-database isolation model

The first SaaS profile uses one PostgreSQL database and shared tables with mandatory UUID `tenant_id` columns. Isolation is defense in depth:

1. Authentication establishes a platform user.
2. Authorization establishes an active organization, workspace and permissions.
3. A transaction sets tenant context using a parameterized `SET LOCAL`/configuration function.
4. Repository queries include tenant predicates.
5. PostgreSQL Row-Level Security applies `USING` and `WITH CHECK` policies.
6. Composite keys and constraints include `tenant_id` where cross-row ownership matters.
7. Cache keys, object paths, jobs, vector queries, logs and metrics carry tenant scope.

The runtime database role must be `NOBYPASSRLS`, must not own protected tables and must not be a superuser. Tenant tables use `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`. Missing or invalid tenant context is default-deny. Migration, backup and break-glass roles are separate, non-application identities with audited use.

RLS is not sufficient by itself: PostgreSQL integrity checks can bypass row security, so schema design and error handling must prevent constraint-based cross-tenant disclosure. Policy expressions must avoid race-prone membership lookups where possible.

## Current implementation

- Alembic revision `20261222_0001` creates organizations, workspaces, memberships and platform-user identity references.
- Alembic revision `20261222_0002` makes an unset or cleared transaction-local tenant setting evaluate to no visible rows instead of an invalid UUID cast.
- Workspace identity is unique within a tenant; membership uses a composite tenant/workspace foreign key.
- Organizations, workspaces and memberships have enabled and forced RLS with matching `USING` and `WITH CHECK` policies.
- `aura_runtime` is `NOLOGIN`, `NOSUPERUSER` and `NOBYPASSRLS`; it receives DML only on tenant tables.
- `aura_app` is separately provisioned, receives membership in `aura_runtime` and owns no protected table.
- Tenant and workspace settings are applied with transaction-local `set_config`; workspace context is explicitly cleared when absent.
- The migration service receives the admin database URL; the long-running backend receives only the application URL.

Static tests and offline migration rendering pass locally. GitHub Actions run `51124680345` applied the migrations to PostgreSQL and passed all four live tests for cross-tenant reads/writes, connection-pool context reset and platform-user denial. PostgreSQL remains unavailable on the local workstation.

## Context propagation

- HTTP: organization/workspace are resolved from authenticated membership, never trusted directly from a client header.
- Background tasks: immutable envelopes contain `tenant_id`, `workspace_id`, actor, correlation ID, entitlement snapshot/version and idempotency key.
- Database pool: tenant context is transaction-local and verified before queries; connections are never returned with session-scoped tenant state.
- Cache: keys start with a versioned tenant namespace; bulk invalidation cannot cross the namespace.
- Object storage: bucket policy or prefix authorization uses non-guessable tenant/workspace prefixes and signed short-lived operations.
- Search/vector: every query has a mandatory tenant predicate before similarity ranking.
- Observability: tenant identifiers are structured dimensions, while personal data and secrets are excluded.

## Required isolation tests

- Every tenant table has a non-null tenant identifier, enabled/forced RLS and expected policies.
- Runtime role cannot bypass RLS, alter policies or own protected tables.
- Reads, inserts, updates, deletes, joins, aggregates and vector searches fail across tenants.
- Foreign keys and unique conflicts do not reveal another tenant's records.
- Pooled connections cannot inherit prior tenant context.
- Tasks, cache entries, signed object URLs, exports and deletions remain tenant-scoped.
- Platform-support access requires a reason, time-bounded elevation and an audit event.

## Enterprise evolution

Tenant routing will be hidden behind a data-access boundary so selected enterprise tenants can later use dedicated databases or infrastructure. Dedicated placement must preserve the same tenant identity, authorization, export, audit and API contracts.

## Lifecycle, export and deletion semantics (AURA-018)

- Organization creation is the only tenant-creating path; the creator becomes the owner of the first workspace and a subscription for `AURA_DEFAULT_PLAN_CODE` is created in the same transaction. Onboarding usage for the first workspace and owner is recorded in the ledger. Creation is idempotent per identity and key.
- Roles are held per workspace membership. Tenant-level actions (workspaces, members, invitations, export) authorize against the caller's highest active role in the tenant. Only owners grant or change owner roles and export; the last active owner is protected.
- Invitation tokens are bearer secrets: random 256-bit values, shown once, stored as SHA-256, single use, 7-day expiry. Acceptance looks the token up through a narrow `SECURITY DEFINER` function that returns only identifiers, then completes inside the tenant context. Directory reads (member list) also use a definer function bound to `aura.tenant_id`; the runtime role still has no direct access to `platform_users`.
- `invitations` and `product_profiles` carry `tenant_id`, composite foreign keys, enabled and forced RLS and runtime grants. Cross-tenant requests receive the same opaque denial as missing records.
- Export: owners can download a tenant bundle (secrets, token hashes and sessions are never included) and the export itself is audited. Platform users are global identities and are exported only as display name and email within the tenant's membership list.
- Deletion: members are removed by hard-deleting the membership row (audited). Workspaces and products are archived, not deleted. Whole-tenant deletion is an operator procedure: deleting the `organizations` row cascades to every tenant-owned relational record (workspaces, memberships, invitations, products, profiles, subscriptions, ledger, audit events); cache, object-storage and search data must be purged by prefix first (those stores are not yet populated). Platform users are not deleted with a tenant; erasure of a global identity is a separate privacy workflow.
- Quota semantics: usage events are append-only and positive, so removing a member or archiving a product or workspace does not release a consumed unit; restore operations re-check the entitlement against the current active count.
