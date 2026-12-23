# Identity, Authentication and Authorization

Status: OIDC verification and authorization verified; browser session implementation testing
Last updated: 2026-12-23

## AURA-017 browser session contract

- Owner and scope: a browser session belongs to one verified external identity, not to an implicit tenant. Each product request still needs explicit tenant and workspace authorization.
- Roles and entitlements: login itself grants no role or entitlement. The membership and quota kernels remain authoritative.
- Resources and metering: one expiring Valkey state record, one session record per login, one per-identity session index and one rate-limit counter per source network; no billable unit or external AI action. State is consumed once. Session identifiers are hashed in cache keys.
- Audit and failure: login state, token exchange, ID-token/nonce validation, first-login provisioning and the security-event write fail closed (no session is issued). Valkey outages return `503`; the login rate limiter also fails closed in production. Sign-out, revoke and expiry events are best-effort after the revocation has already happened.
- Export and deletion: sessions hold minimal identity claims and expire (see timeouts); logout and revoke-all remove the cache records. Tenant export does not include browser session secrets. `security_events` is platform-scoped, not tenant-owned; it is excluded from tenant export and retained under the platform retention policy (retention job is not yet implemented).
- Profiles: cloud SaaS, self-hosted and private enterprise can configure an official OIDC authorization endpoint, token endpoint and confidential client. Production URLs require HTTPS.

The browser uses authorization code with PKCE, a per-login `nonce` and a same-site, HTTP-only login-state cookie. The backend exchanges the code, validates the access token through the JWKS verifier, and validates the ID token (signature, issuer, audience = browser client, `nonce`, subject equal to the access token subject). The GUI receives identity display fields and a session-specific CSRF token from `/api/v1/browser-session/me`; browser JavaScript never receives access or refresh tokens. Product writes can use the session only with an allowed Origin and matching CSRF token; bearer API clients retain their existing path.

### Session model

- Server-side only: the cookie holds an opaque 256-bit random identifier; Valkey stores `browser-session:<sha256(id)>` with the identity claims, CSRF token, `created_at` and `last_seen`. A record with missing timestamps is treated as expired.
- Timeouts (all configurable): `AURA_BROWSER_SESSION_IDLE_SECONDS` (default 1800, 60-86400) and `AURA_BROWSER_SESSION_ABSOLUTE_SECONDS` (default 28800, 300-2592000; idle may not exceed absolute). The Valkey TTL equals the absolute limit and is never extended; `last_seen` is refreshed at most every 30 seconds with `SET XX KEEPTTL`, so a revoked session cannot be resurrected.
- Rotation: every login issues a new identifier; a session cookie presented at the callback is revoked, which prevents fixation. State is single-use (`GETDEL`).
- Concurrency cap: `AURA_BROWSER_SESSION_MAX_PER_IDENTITY` (default 5). A per-identity sorted set evicts the oldest sessions beyond the cap at login.
- Logout: `POST /api/v1/browser-session/logout` (Origin required) deletes the server-side record and clears the cookie. `POST /api/v1/browser-session/revoke-all` (Origin and `X-CSRF-Token` required) revokes every session of the caller's identity and returns `{"revoked": n}`.
- Cookies: `HttpOnly`, `SameSite=Lax`; `Secure` in production (override with `AURA_BROWSER_SESSION_COOKIE_SECURE`, which cannot be `false` in production). Production names the cookie `__Host-aura_session` with `Path=/`. `SessionCookieAliasMiddleware` exposes it to handlers as `aura_session` and drops any plain `aura_session` cookie in production, so existing readers keep working and a sibling subdomain cannot plant a session cookie. Other environments use `aura_session` with `Path=/api/v1`.
- Rate limiting: login start and callback use a fixed-window Valkey counter per truncated source network (`AURA_BROWSER_LOGIN_RATE_LIMIT`, default 20 per `AURA_BROWSER_LOGIN_RATE_WINDOW_SECONDS`, default 60) and return `429` with `Retry-After`. Behind a reverse proxy, run uvicorn with trusted `--proxy-headers/--forwarded-allow-ips` so the client address is correct.

### Security events and platform user provisioning

- `security_events` (migration `20261224_0007`) is platform-scoped, with forced RLS. The runtime role has `INSERT` only (grant and an insert-only policy): it cannot read, update or delete events, and tenant context cannot read them.
- Event types: `sign_in_succeeded`, `sign_in_failed`, `sign_out`, `session_revoked` (reasons `rotated`, `session_cap`, `user_revoke_all`), `session_expired` (reasons `idle_timeout`, `absolute_timeout`). Rate-limited requests are not recorded, so an attacker cannot flood the table.
- Stored fields: issuer, SHA-256 of `issuer|subject`, `user_id` when known, IP network prefix only (/24 IPv4, /48 IPv6), user agent truncated to 200 printable characters, correlation ID (a safe `X-Request-ID` or a generated one), reason code. No tokens, codes, cookies, session identifiers, emails or raw addresses.
- `provision_platform_user(issuer, subject, email, display_name) RETURNS uuid` is `SECURITY DEFINER`, executable by the runtime role only, and upserts by `(issuer, subject)`. The email is used only when the identity provider marks it verified and no other identity owns it; otherwise a non-routable placeholder is stored, so a claimed email cannot take over another account. Provisioning creates identity only: it never creates or exposes any organization, workspace or membership. It runs in the same transaction as the `sign_in_succeeded` event.
- Idle-timeout expiry is recorded when the expired record is next presented; a cookie that is never presented again leaves the record to the Valkey TTL without an event.

### End-to-end proof

The CI job `e2e-identity` runs PostgreSQL (pgvector image), Valkey and Keycloak 26.8.1 with the `aura-test` realm (client `aura-web-e2e` with an exact redirect URI and PKCE, user `e2e-owner`), applies migrations, seeds one organization, workspace and `products.count` plan (`backend/tests/e2e/seed.py`), starts uvicorn, and drives a Playwright Chromium browser through `backend/tests/e2e/test_browser_login_flow.py`: login start, the Keycloak form, callback, `/me`, cookie flags, platform-user provisioning and event row, workspace discovery (empty before membership, then the seeded workspace), product creation (rejected without CSRF or with a foreign Origin; `201` then idempotent replay), product list, logout and rejection of a replayed old cookie, and the `sign_out` event. All credentials are inert, CI-only values. This job has not yet run; it is recorded as verified only after a passing CI run.

## Boundary

Authentication proves an external identity. Authorization is an AURA domain decision. A verified token may identify a `PlatformUser`, but identity-provider groups, roles and tenant claims never grant organization, workspace, product or platform access directly.

The request path is:

1. The client obtains an access token from the configured OpenID Provider. Browser clients use Authorization Code with PKCE; implicit flow and resource-owner password flow are not supported production paths.
2. AURA validates the token signature against the configured JWKS and requires the configured issuer, audience, expiry, issue time and non-empty subject.
3. AURA maps `(issuer, subject)` to its platform identity. Email and display name are profile data, not stable authorization identifiers.
4. AURA loads active memberships, role grants and tenant/workspace status from its own database.
5. The application establishes tenant context only after authorization succeeds. RLS is a secondary control, not the permission decision.

The implemented `/api/v1/identity/me` endpoint returns verified external identity claims only. It deliberately returns no roles, permissions or tenant context.

## Supported provider profile

Keycloak 26.8.1 is the pinned default self-hosted proof target. AURA remains provider-neutral and accepts a standards-compliant OIDC issuer through explicit configuration. Cloud SaaS and private-enterprise deployments may use another approved OIDC provider without changing application authorization.

GitHub Actions run `51134699250` verified the CI proof with a disposable Keycloak realm, a confidential service account, client credentials, JWKS key discovery and an `aura-api` audience. It does not enable password grant. Human browser login, recovery, MFA, social login, enterprise federation and session/device controls remain Phase 3 work.

Production Keycloak requires a durable supported database, HTTPS with a fixed hostname, a reverse proxy, protected administration endpoints, health/metrics isolation, backups and at least two instances where login availability requires high availability. Development mode is never a production profile.

## Token policy

- Accepted signing algorithm: `RS256` only until another algorithm is deliberately reviewed and tested.
- Required claims: `iss`, `aud`, `sub`, `iat` and `exp`.
- Production issuer and JWKS URLs must use HTTPS.
- JWKS are cached for five minutes; key IDs drive rotation-safe lookup.
- Clock skew is configurable from 0 to 300 seconds and defaults to 30 seconds.
- Invalid or missing tokens receive a generic `401` with `WWW-Authenticate: Bearer`; verifier configuration failure returns `503`.
- Access tokens, authorization codes, refresh tokens and client secrets must never enter logs, analytics, agent context or browser storage controlled by application JavaScript.

## Application authorization contract

The authorization kernel resolves `(issuer, subject)` to an active `PlatformUser` through a narrowly granted database function, then evaluates an explicit permission against an active tenant/workspace membership under forced RLS. It defaults deny and returns an opaque denial without revealing which identity, tenant, workspace or permission check failed.

Authorization inputs are: platform user, tenant, workspace, requested permission, resource scope, entitlement snapshot and request context. Outputs are allow/deny, stable reason code, policy version and audit metadata. Provider roles may be retained as diagnostic identity metadata but are never authorization inputs.

## Two-factor and social login (self-hosted Keycloak; unverified until run on Docker)

- Realm `aura` ships OTP policy TOTP/SHA1/6 digits/30 s/look-ahead 1 (authenticator-app compatible), WebAuthn policies, the realm role `aura-mfa-required` and the browser flow `aura-browser` (`infrastructure/keycloak/aura-realm.template.json`). The second factor (authenticator-app TOTP, REQUIRED inside the conditional subflow; WebAuthn is DISABLED because as an ALTERNATIVE it blocks users with no enrolled factor in Keycloak 26.8) is conditional on the realm role named by `AURA_MFA_ROLE` (default `default-roles-aura` = every user). Users without a factor are sent through enrolment. Recovery codes are a Keycloak 26.x preview feature and are not enabled; operators reset a lost device with `deploy-selfhost.sh --reset-mfa <email>`.
- The backend surfaces `acr` and `amr` from the access token on `IdentityPrincipal` (informational only). Keycloak does not emit `amr` without a custom mapper, so the API does not gate actions on it; MFA is enforced at the identity provider.
- Social providers (Google, Microsoft, GitHub) are created, updated or removed by `scripts/ops/keycloak-configure.sh` from `AURA_SOCIAL_*` variables, using the default "first broker login" flow (no auto-link of unverified e-mail, `trustEmail=false`).

## Current limitations

- Browser login/session hardening is implemented and unit-tested; the real-browser Keycloak proof (`e2e-identity`) is awaiting its first CI run. Recovery, refresh tokens, a session/device list UI and a security-event retention job remain unimplemented.
- First login provisions a platform user, but onboarding (organization creation, invitations, account linking) is not implemented; membership is still seeded or administered.
- Production deployments must supply a trusted proxy configuration for the rate-limit source address.
- Keycloak has not run locally because Docker is unavailable; the disposable live proof passed in CI run `51134699250`.

## Primary references

- [Keycloak OIDC endpoints and JWKS](https://www.keycloak.org/securing-apps/oidc-layers)
- [Keycloak production configuration](https://www.keycloak.org/server/configuration-production)
- [Keycloak container guidance](https://www.keycloak.org/server/containers)
- [Keycloak health endpoints](https://www.keycloak.org/server/health)
- [Keycloak 26.8.1 security-fix release](https://www.keycloak.org/2026/10/keycloak-2681-released)
