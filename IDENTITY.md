# Identity, Authentication and Authorization

Status: OIDC verification and baseline application authorization verified in CI
Last updated: 2026-12-22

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

## Current limitations

- No browser login or frontend token lifecycle exists.
- No platform-user provisioning/linking API exists; identity records are currently migration/test seeded.
- The baseline owner/admin/operator/viewer evaluator exists, but no protected business endpoint uses it yet.
- No refresh-token, logout, revocation, session/device or MFA flow exists.
- Keycloak has not run locally because Docker is unavailable; the disposable live proof passed in CI run `51134699250`.

## Primary references

- [Keycloak OIDC endpoints and JWKS](https://www.keycloak.org/securing-apps/oidc-layers)
- [Keycloak production configuration](https://www.keycloak.org/server/configuration-production)
- [Keycloak container guidance](https://www.keycloak.org/server/containers)
- [Keycloak health endpoints](https://www.keycloak.org/server/health)
- [Keycloak 26.8.1 security-fix release](https://www.keycloak.org/2026/10/keycloak-2681-released)
