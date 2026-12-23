# Platform administration

Status: implemented, unverified against live PostgreSQL (tests written, skipped locally).

## Model

- `platform_admins` (user, role `super_admin|support|readonly`) is platform data, not tenant data. The runtime role has no grant on it or on `platform_audit_events`. Roles are managed only through the operator CLI (`python -m app.cli platform-admin grant|revoke`); there is no HTTP path to self-escalate.
- Admin reads and writes run through SECURITY DEFINER functions (`admin_*`, migration 20261226_0018). Each call re-checks the caller's platform role, and every mutation writes `platform_audit_events` in the same transaction with an idempotency key (replays are absorbed and return `idempotent_replay`). User searches are audited too (query length only).
- The functions return operational metadata only: tenant name/slug/status/plan/subscription status/workspace and member counts/created_at; user email/status/tenant count; job ids, types and error codes (never payloads). They never return tenant content. Owner-role RLS policies exist only for the specific tables and commands those functions need (select on organizations/workspaces/memberships/subscriptions/billing_customers, update on organizations/workspaces/subscriptions).
- Feature is selected by `AURA_PLATFORM_ADMIN_ENABLED` (default false; routes 404 `admin_disabled`).

## Role matrix

| Capability | readonly | support | super_admin |
|---|---|---|---|
| tenants, users, flags, stops, health, dead letters, announcements, audit (read) | yes | yes | yes |
| suspend / reactivate tenant, retry dead-lettered job, request support access | no | yes | yes |
| plan override, set platform flag, engage/release platform stop, create announcement | no | no | yes |

Suspending a tenant sets the organization and its active workspaces to `suspended`; membership authorization already requires an active workspace, so members are locked out. Reactivation restores suspended workspaces. Plan override changes the subscription's plan version (audited in `subscription_events` as `admin_override`).

## Support access to tenant content

Admins have no content path. `support_access_grants` (tenant RLS) models a request (reason, 5-480 minutes) that a tenant owner approves, declines or revokes; approval sets `expires_at`. Enforcement hook: any future endpoint reading tenant content must call `app.admin.support_access.has_active_support_grant` and then use a normal `tenant_transaction`. Owner decisions are written to the tenant audit log; requests and admin revokes to the platform audit log.

## Endpoints

All under `/api/v1/admin` and require an authenticated platform admin; mutations require `Idempotency-Key` and a `reason` (3-500 chars): tenants (list/get/suspend/reactivate/plan), users, feature-flags, emergency-stop, system/health, jobs/dead-letter and jobs/{id}/retry, announcements, audit, tenants/{id}/support-access. Public: `GET /api/v1/announcements/active`, `GET /api/v1/plans`.

The `GET /api/v1/admin/business-summary?days=` endpoint (readonly and above, migration `20261231_0027`) returns counts only: organizations (total, active, suspended, new), workspaces, members and subscription-state counts. Beta requests, revenue and per-organization activity are not recorded and are reported as not tracked.
## Beta requests and feedback

`beta_requests` (public waitlist, platform data) and `feedback_reports` metadata are reachable only through `admin_*` SECURITY DEFINER functions (migration 20261231_0026). readonly: list beta requests and feedback metadata; support and super_admin: export/approve/decline/erase a beta request, change feedback status (reason required), and read feedback content only under an approved support-access grant (`GET /admin/tenants/{tenant_id}/feedback/{id}`, audited as `feedback.content_read`). See `docs/BETA.md`.
