# Tenant isolation

AURA isolates organizations in two layers: every query filters by `organization_id` in application code, and on
PostgreSQL the database enforces the same rule with row-level security (RLS), so a missing filter or an injection
bug cannot read another organization's rows.

## Design

- Migration `drizzle/0006_rls.sql` creates the NOLOGIN role `aura_app` and grants it DML on all tables
  (and on future ones through default privileges).
- `aura_tenant_ok(organization_id)` is true when `aura.tenant` is `system`, or equals the row's organization, and
  false when the setting is empty, unset or malformed (fail closed). NULL organizations match in system context only.
- Every table that has an `organization_id` column gets RLS plus one policy (`aura_tenant_isolation`, USING and
  WITH CHECK). `organizations` is keyed on `id`. `app_settings` (installation secrets such as the setup token) is
  system-only (`aura_system_only`).
- Deliberately without RLS: `users` (inviting an existing account looks it up by e-mail across organizations;
  memberships and sessions, which grant access, are protected), `rate_limits`, `worker_heartbeats`.
- The owner/migration role bypasses RLS (table owner or superuser). The application never runs queries as it:
  `src/db/index.ts` wraps `pool.connect` (used by `Pool.query` and by drizzle transactions) so every checkout runs
  `set_config('role','aura_app')` and `set_config('aura.tenant', <context>)` first. Migrations run before the wrapper.

## Context (`src/db/tenant.ts`)

- `runAsTenant(orgId, fn)`, `runAsSystem(fn)` (alias `withSystem`), `enterTenant(orgId)`, `enterSystem()`, `currentTenant()`.
- `requireSession` validates the cookie in system context, then calls `enterTenant(session.organization.id)`
  (AsyncLocalStorage plus a per-request React `cache` holder, because `enterWith` inside an async helper does not
  reach its caller).
- Worker: jobs with an `organizationId` run in `runAsTenant`; cross-organization jobs (publish.due, orchestrator.tick,
  growth.autopilot, maintenance, sales.followups, performance.collect) and claiming/recovery/scheduling run as system.
- `login`, `verifySecondFactor`, `createFirstOwner`, `validateSession`, `destroySession`, setup-token helpers and
  session listing are system-context internally.

## Switching it on

Set `AURA_RLS=on` (only effective with `DATABASE_URL`; default is off so a missing wrapper cannot break an
existing install). Development with embedded PGlite always uses application-level isolation only. Run
`psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify-rls.sql` after migrating, and make sure the connecting
role may `SET ROLE aura_app` (the migration grants it to the migrating role).

Unauthenticated code must run in system context or it sees nothing (by design). Add `enterSystem()` (from
`@/db/tenant`) as the first line after `getDb()` in: `src/app/actions.ts` (public sign-up action near line 360),
`src/app/p/[slug]/page.tsx` (lines 14, 48), `src/app/l/[code]/route.ts` (10), `src/app/u/[token]/page.tsx` (24) and
`actions.ts` (9), `src/app/api/unsubscribe/[token]/route.ts` (9), `src/app/api/oauth/[kind]/callback/route.ts` (52,
before the state is resolved to an organization; then `runAsTenant` for the connector write),
`src/app/api/v1/conversions/route.ts` (47: system for the API-key lookup, then `runAsTenant(key.organizationId)`),
`src/app/api/health/route.ts` (9, only if it reads tenant tables). Login, logout and setup need nothing: the
auth-core functions they call are system-scoped.

## Sessions

A session lives 14 days at most and is dropped after 7 idle days (the idle deadline slides, refreshed at most hourly).
Signing in issues a fresh id and revokes any session the browser still held. Settings > Account lists active sessions
(browser, signed in, last active) and can sign out one or all others; revocations are audited.

## What is verified where

`src/test/rls.test.ts` runs on PGlite with `SET ROLE aura_app`: policies exist for every org-scoped table
(derived from the schema), isolation of select/update/delete/insert, fail-closed and system behaviour, and the
checkout wrapper with a fake client. Needs a real PostgreSQL: the `pg` pool path end to end, `GRANT aura_app TO <login role>`
for non-superuser roles, and pooler behaviour (use session pooling, or transaction pooling only with
`set_config(..., true)` inside transactions; the wrapper uses session-level settings).
