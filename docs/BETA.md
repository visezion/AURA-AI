# Private beta program

Status: implemented; live PostgreSQL tests pass locally (see `TESTING.md`). Migration `20261231_0026`.

Two small features: a public waitlist for business owners who want beta access, and in-app feedback for signed-in users. No fake data is created and no email is sent to anyone but an applicant who typed their own address.

## Feature record (AGENTS.md pre-implementation checklist)

| | Beta waitlist (`beta_requests`) | In-app feedback (`feedback_reports`) |
|---|---|---|
| Tenant owner | None. Platform data. An applicant is not a member of any organization yet, so no tenant can own the row. Same class as `platform_admins`, `announcements`. | Organization (`tenant_id`), attributed to the workspace the member was acting in (`workspace_id`). Forced RLS. |
| Who can read | Platform admins only (readonly: list; support and super_admin: export, review, erase). The runtime role has no table grant; reads and writes go through SECURITY DEFINER functions. | Submitter (own reports); organization owners and admins (all of the org's reports). Platform admins see metadata only (type, severity, status, length, organization name) via `admin_list_feedback`; the message needs an approved, unexpired support-access grant (`support_access_required` otherwise). |
| Roles | Public submit/confirm/erase (no identity). Admin review needs `support`. | Submit: any active member (`workspace:read`). Triage/resolve: `membership:manage` (owner, admin). Personal access tokens are refused (human feature). |
| Entitlements and metering | None consumed: a row costs no plan resource. Abuse limits instead: per-IP token bucket (`AURA_BETA_RATE_IP_PER_MINUTE`, default 5/min), Origin allow-list, honeypot, one row per email. | None consumed. Abuse limit: `AURA_FEEDBACK_MAX_PER_USER_PER_HOUR` (default 20, 429 `rate_limited`). Strictly bounded text (4000 chars). |
| Audit | `platform_audit_events`: `beta_request.submit`, `.confirm`, `.erase` (actor role `public`, no personal data in the event) and `.approved`, `.declined`, `.export`, `.erase` by admins with idempotency keys and a note/reason. | Tenant `audit_events`: `feedback.submitted`, `feedback.triaged`, `feedback.resolved`. Platform status changes and content reads: `platform_audit_events` (`feedback.triaged`, `feedback.resolved`, `feedback.content_read`) with the target tenant. |
| Idempotency | Duplicate email stores one row; admin mutations need `Idempotency-Key` (replays return `idempotent_replay`). | `Idempotency-Key` per tenant (same content replays 200, different content 409). |
| Failure handling | Mail failure leaves the row `unconfirmed` (logged by code only); response is the same. Rate-limit store down in production fails closed (503). | Plain 4xx/5xx; nothing partial (single transaction). |
| Export / deletion | Admin export of one applicant (`GET /admin/beta-requests/{id}/export`, audited). Erasure: applicant link in the confirmation email (GET shows a form, POST deletes), or admin erase with a reason. Both are audited without personal data. | Included in the owner tenant export (`feedback_reports`). Deleted with the organization (FK cascade). Submitter id is nulled if the user is deleted. |
| Deployment profiles | All. Confirmation email needs a platform mail sender; without it the feature still works and says so. | All. |

## Public flow

1. `GET /api/v1/public/beta/consent` returns the current consent text, its version and whether this deployment can send the confirmation email.
2. `POST /api/v1/public/beta` with name, work email, company, website, what they want to market, `consent: true`, `consent_text_version` and the hidden `hp` honeypot field. Responses are always `202 {"status":"received"}`: honeypot hits, duplicates and resends look identical, so applicants cannot be enumerated. Errors: `origin_denied` (403, Origin must be a console origin or the public base URL), `consent_required`, `consent_version_unknown`, `invalid_email` (422), `rate_limited` (429).
3. The console serves `/beta` without sign-in (`frontend/src/features/beta/BetaPage.tsx`).
4. Stored: the submitted fields, consent version and SHA-256 of the exact text, consent time, /24 (/48) IP prefix and a user-agent hash. Never the full IP. Confirm and erase tokens are random and stored only as SHA-256 hashes.

### Double opt-in and what is honestly verified

If `AURA_PLATFORM_MAIL_HOST` and `AURA_PLATFORM_MAIL_FROM` are set (optional `_PORT`, `_SECURITY` starttls|ssl|none, `_USERNAME`, `_PASSWORD`), the applicant gets a message with a confirm link (valid 48 hours; `GET /public/beta/confirm`) and an erase link. Delivery uses the existing SMTP transport, including its SSRF guard (`AURA_AI_PRIVATE_HOSTS_ALLOWED` governs private SMTP hosts). Confirming sets `confirmed_at` and moves `unconfirmed` to `confirmed`.

If no sender is configured (the default), requests stay `unconfirmed`, the form tells the applicant so, and the admin queue labels them. There is no tenant-level sender fallback: tenant SMTP settings belong to tenants and are never used for platform mail. Tests use an in-memory fake transport; no real SMTP delivery has been exercised.

## Platform admin review

Console: Platform Admin > Beta requests and Feedback tabs (`frontend/src/features/admin/BetaAdmin.tsx`). API under `/api/v1/admin/beta-requests` and `/api/v1/admin/feedback`. Statuses: `unconfirmed`, `confirmed`, `approved`, `declined`.

Gap (deliberate): approval records the decision, reviewer and note only. The existing invitation path (`app/core/lifecycle.py::create_invitation`) is tenant-scoped: it needs an organization and a workspace that an applicant does not have yet, and registration is Keycloak-driven. No auth flow was invented. An operator invites approved applicants by hand (create their organization through normal sign-up, or invite them to an existing one). A future task can add "invite on approval" once a platform-owned organization for onboarding exists.

## Feedback

Console: user menu > Send feedback (dialog), and Settings > Feedback (list; owners/admins can triage and resolve). Types `feedback | bug | feature_request`, optional severity `low|medium|high|critical`, optional page path. Workflow `new -> triaged -> resolved` (and `resolved -> triaged` to reopen); other moves return 409 `invalid_transition`. Org admins and platform support may both move status; platform moves are written to the platform audit log with a reason.

## Tests

`backend/tests/integration/test_postgres_beta.py` (live PostgreSQL: honeypot, origin, consent, per-IP rate limit, duplicate uniformity, double opt-in, expiry, erase by token and by admin, role boundaries, cross-tenant denial in API and RLS, support-grant gating, export, cascade deletion), `backend/tests/test_beta.py` (unit), `frontend/src/test/beta.test.tsx` (form and feedback dialog).
