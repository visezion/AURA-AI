# Consent-based email and lead management

Status: implemented, live-PostgreSQL tests written but not yet run in this worktree  
Migration: `20261226_0016`

## Tenancy and ownership

| Item | Value |
|---|---|
| Tenant owner | organization (`tenant_id`); every row also carries `workspace_id` with composite FKs |
| Roles | read `workspace:read`; write `workspace:write`; settings, forms, imports, contact export/erase `email:manage` (owner, admin) |
| Entitlement | `emails.monthly` (community: 5000), reserved and committed per message |
| Metering | one `usage_events` row per delivered campaign message; double opt-in and test emails are not metered |
| Audit | every mutation writes `audit_events` in the same transaction; unauthenticated actions are recorded as append-only consent/suppression rows |
| Failure handling | fail closed: no key, sender, consent, quota or limiter means no send |
| Export/deletion | `GET /contacts/{id}/export` (JSON); `POST /contacts/{id}/erase` deletes the contact and everything that cascades, keeping only the keyed suppression hash |
| Profiles | all deployment profiles; requires an SMTP relay chosen by the workspace |

## Consent model

* Only addresses that gave consent are mailed: double opt-in from a signup form, or an import with a recorded attestation (default: re-confirmation by double opt-in).
* `consents` is append-only for the runtime role (INSERT and SELECT grants only). The latest row per (contact, purpose) decides. Evidence holds the form id, consent text version and SHA-256, IP prefix (/24 or /48), user-agent hash and timestamps; never a full IP or user agent.
* `suppressions` are tenant-wide, immutable (INSERT/SELECT only) and keyed by `HMAC-SHA256(email, tenant)`; they are checked before every message and by every public flow. Reasons: unsubscribed, bounced, complained, manual (erasure).
* No purchased lists, no mailing without a granted consent. A re-subscribe attempt for a suppressed address is silently ignored; lifting a suppression needs a database administrator by design.

## Public endpoints (no authentication)

All under `/api/v1/public`, per-IP rate-limited (`AURA_RATE_LIMIT_PUBLIC_PER_MINUTE`) plus a per-form bucket. No cookies are read, so there is no CSRF surface. Errors are uniform and never name tenants.

* `POST /forms/{form_token}/subscribe` `{email, name?, consent_text_version}` returns `202 {"status":"pending_confirmation"}` for every valid request (new, existing, suppressed). Unknown form 404; `Origin` header present and not in the form's `allowed_origins` 403.
* `GET /confirm?token=` confirms (idempotent) and returns an HTML page. Link scanners that prefetch GET links could confirm on a user's behalf; the token is single use and bound to the pending consent.
* `GET /unsubscribe?token=` renders a page with a button; `POST /unsubscribe?token=` performs the RFC 8058 one-click unsubscribe. Every campaign message carries `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`.
* `POST /email/events/{webhook_token}` bounce/complaint/delivery ingestion. Headers `X-Aura-Timestamp: <unix seconds>` (must be within 5 minutes of server time) and `X-Aura-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>." + raw body>` using the signing secret from `POST .../email/settings/webhook`. The `WebhookVerifier` protocol in `app/email/public.py` is the port for provider-specific schemes (SNS certificate, Mailgun, ...). Bounce/complaint add a suppression and withdraw consents. Open/click events are ignored unless `tracking_enabled` is true (default off). A repeated signed delivery within the window is rejected with 409 (`replayed_delivery`); the replay store is Valkey and fails closed (503) when unavailable.

Tokens (`v1.<purpose>.<expiry>.<nonce>.<signature>`) are HMAC-signed and expiring, and only their SHA-256 is stored. Form tokens and webhook tokens are shown once.
Token resolution uses three narrow `SECURITY DEFINER` functions (`resolve_signup_form`, `resolve_email_token`, `resolve_email_webhook`) that return identifiers/config only.

## Sending

* Port `EmailTransport`; `SmtpTransport` (stdlib smtplib in a thread, STARTTLS or SSL) and `FakeTransport` for tests. SMTP password is sealed with AES-256-GCM (AAD = tenant, workspace, purpose) under a key derived from `AURA_EMAIL_SECRET_KEY` and is never returned. A later change may move it to `app/core/secrets.py`.
* Jobs: `email.send_campaign` (capability `publishing`) and `email.send_confirmations`. Per message: campaign still `sending`, emergency stop off (unknown state counts as stopped), consent granted for the list purpose, not suppressed, `emails.monthly` reservation, per-tenant rate bucket. Messages are unique per (campaign, contact). Transient SMTP errors retry up to `AURA_EMAIL_MAX_MESSAGE_ATTEMPTS` and then the job retries with backoff; permanent errors fail the message. Quota exhaustion marks the rest `skipped: quota_exceeded` and the campaign `failed`.
* A complete sender identity (name, address, postal address, SMTP) is required before scheduling; every message gets the postal footer and unsubscribe link.
* Campaign body: manual text, or a snapshot of an approved `newsletter` content asset (re-validated when scheduling). Bodies are plain text; HTML is generated with escaping.

## Environment

`AURA_EMAIL_SECRET_KEY` (32+ chars, required), `AURA_PUBLIC_BASE_URL`, `AURA_EMAIL_TENANT_SENDS_PER_MINUTE`, `AURA_EMAIL_SEND_BATCH_SIZE`, `AURA_EMAIL_MAX_MESSAGES_PER_RUN`, `AURA_EMAIL_MAX_MESSAGE_ATTEMPTS`, `AURA_EMAIL_TOKEN_TTL_HOURS`, `AURA_EMAIL_IMPORT_MAX_ROWS`, `AURA_RATE_LIMIT_PUBLIC_PER_MINUTE`.

## Known limitations

* The embedded-form browser flow needs the global CORS allow-list to include the embedding origin or a server-side proxy; per-form `allowed_origins` is enforced but does not extend CORS.
* SMTP host validation rejects private/loopback literals on SaaS deployments; hostnames resolving to private ranges are not re-checked at connect time.
* Provider message ids are the generated `Message-ID`; webhook events must reference it.
* No manual contact creation endpoint (contacts arise from forms and consented imports).
