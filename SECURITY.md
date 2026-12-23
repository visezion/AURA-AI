# Security

Status: Requirements baseline; initial tenant database controls live-verified in CI
Last updated: 2026-12-22

The initial structured threat model and data classification are in `docs/THREAT_MODEL.md`. Every listed treatment remains unverified until its implementation test passes.

## Security objectives

- Protect credentials, product data, personal data and unpublished content.
- Prevent cross-tenant access at application, database, cache, object, worker, search and observability layers.
- Enforce least privilege across users, agents, tools and external integrations.
- Prevent unauthorized publication, communication and account modification.
- Preserve integrity and provenance of knowledge, generated claims and analytics.
- Provide auditable emergency-stop, incident-response, backup and recovery paths.

## Required controls

- Strong authentication, role-based authorization and product-scoped access.
- Mandatory tenant/workspace context, restricted PostgreSQL runtime roles and enabled/forced RLS on tenant tables.
- Tenant-scoped cache keys, object paths, task envelopes, vector queries, usage records and audit events.
- Encryption in transit and at rest, with secrets kept outside source control and application logs.
- Scoped integration tokens, rotation and revocation. Channel tokens and OAuth client secrets are envelope-encrypted (AES-256-GCM, AAD = tenant + secret + purpose; ADR-014), never returned by any API, and master keys rotate via `python -m app.cli rotate-secrets`. Bluesky app passwords are never stored.
- Personal access tokens for external agents/MCP: workspace-bound, role-capped at the creator's current role, scoped (approve/publish only by explicit scope), mandatory expiry, HMAC-SHA256 digest at rest keyed from the secret-store master key, default-deny route allow-list, per-token rate limit, audit with `via_token_id`; never valid for platform-admin, tenant or member administration (see `docs/MCP.md`).
- OAuth Authorization Code with PKCE, state and nonce validation where supported; encrypted refresh tokens and exact redirect URI controls.
- OIDC API tokens require an allow-listed algorithm, signature, issuer, audience, expiry, issue time and subject; production trust URLs require HTTPS.
- Provider-specific data-egress policies enforced before routing, including classification, redaction, residency and retention constraints.
- Fail-closed spending controls that prevent unknown allowance or billing state from entering strict zero-additional-cost routes.
- Immutable or tamper-evident audit events for sensitive actions.
- Rate limits, quotas, idempotency and abuse detection.
- Content QA, claim grounding, duplication checks and approval policies.
- Consent and suppression enforcement for all communications.
- Sandboxed/allow-listed agent tools with strict input and output validation.
- Prompt-injection defenses that treat imported and retrieved content as untrusted data.
- Signed or pinned dependencies, vulnerability scanning and secure build provenance.
- Tested backup, restore and emergency-stop procedures.

## Initial risk register

| Risk | Impact | Initial treatment | Status |
|---|---|---|---|
| Prompt injection through imported content | Unauthorized actions or disclosure | Separate instructions from data; tool policies; approval gates | Open |
| Credential exposure to agents or logs | Account compromise | Secret references; redaction; scoped short-lived access | Open |
| Cross-product data leakage | Confidentiality breach | Product-scoped authorization and retrieval filters | Open |
| Cross-tenant query or pooled-connection context leakage | Platform-wide confidentiality breach | Transaction-local context, explicit predicates, forced RLS, restricted runtime role and negative isolation tests | Initial organization/workspace/membership boundary verified in CI run `51124680345`; wider data-access boundary remains open |
| Cross-tenant cache, object, queue or vector collision | Confidentiality/integrity breach | Versioned tenant namespaces, signed scoped operations and conformance tests | Open |
| Platform support abuses customer-data access | Privacy and trust breach | Justification, time-bounded elevation, least privilege and customer-visible audit | Open |
| Forged or replayed billing webhook changes entitlements | Revenue/access-control harm | Raw-body signature verification, replay window, idempotent receipt and reconciliation | Open |
| Hallucinated or deceptive claims | Legal and reputation harm | Source grounding, claim checks and human escalation | Open |
| Unauthorized or spam communication | Compliance and platform harm | Consent ledger, suppression lists and rate limits | Open |
| Compromised external content/dependencies | Supply-chain compromise | Provenance, validation, pinning and scanning | Open |
| Runaway autonomous workflows | Cost or account harm | Budgets, quotas, kill switch and bounded retries | Open |
| Fabricated or poisoned metrics | Incorrect optimization | Provenance, validation and anomaly detection | Open |
| Unauthorized subscription credential reuse | Account compromise or policy violation | Official SDK/OAuth only; never collect cookies or browser sessions | Open |
| Sensitive data routed to a cloud provider | Confidentiality or regulatory breach | Classification, redaction and connector allow/deny policy | Open |
| Retry/failover duplicates billable requests | Unexpected spend or duplicate effects | Idempotency, attempt ledger and bounded classified retries | Open |
| Inaccurate allowance or cost telemetry | Spending-limit breach | Reservations, reconciliation and fail-closed zero-cost eligibility | Open |
| Malicious custom endpoint | Credential/data theft | Endpoint allow-list, TLS validation, SSRF defenses and scoped secrets | Open |

## Reporting

Until a private reporting address is configured, do not publish suspected exploitable details in a public issue. Notify the repository owner privately. This process must be replaced with concrete contact and response targets before production.


## Tenant-isolation review (pre-production)

- Every SECURITY DEFINER function pins `search_path = public, pg_temp`, is revoked from PUBLIC and granted only to `aura_runtime`; every table with `tenant_id` has FORCE RLS with a tenant policy (live catalog audit, 2026-12-23). Platform tables are not granted to the runtime role.
- Fixed: invitation tokens were bearer-only. Acceptance now requires a verified IdP email equal to the invited address (opaque 410 otherwise; 403 `email_verification_required` for unverified identities), so a leaked token cannot grant a role.
- Fixed: unverified IdP email claims were stored in `platform_users` by lifecycle provisioning and could squat a mailbox address; only verified emails are stored.
- Fixed: `upload_object_bytes` wrote to storage before authorizing and could overwrite an already-scanned object; it now authorizes first and refuses non-pending objects.
- Fixed: Mastodon OAuth callback login-CSRF. The start response sets a short-lived (10 min) HttpOnly SameSite=Lax cookie (`__Host-aura_oauth_bind` in production) holding a random binder; the server-side state stores only its SHA-256, and the callback requires a match (constant-time), then the stored tenant/workspace/user and `channel:manage` re-check. State is single use and is consumed even by a failed attempt. Test: `test_postgres_publishing.py` mastodon flow.
- Fixed: presigned PUT URLs outlived the scan. PUT presign TTL is now `storage_presign_put_ttl_seconds` (default 60 s, max 300 s); registration may record an `expected_sha256` (enforced by the store via `x-amz-checksum-sha256` and re-checked at completion); completion re-reads the bytes after the scan and refuses promotion if they changed; `presign_download` re-verifies size and SHA-256 against the recorded digest before issuing a GET URL. A presigned PUT cannot be revoked, so the residual window is the PUT TTL and any overwrite is detected on download. Test: `test_presigned_object_replacement_is_never_served`.
- Fixed: tenant reactivation re-activated every suspended workspace. `workspaces.suspended_by` (migration `20261227_0019`) is stamped `platform` by platform tenant suspension and only those workspaces are restored. Test: `test_admin_role_hierarchy_and_audited_idempotent_mutations`.
- Fixed: `GET /l/{slug}` had no per-client limit. It now consumes the `public` bucket per hashed client IP (429 + Retry-After); a Valkey outage fails open for this safe method, the same policy as the global limiter for reads. Test: `test_redirect_route`.
- Fixed: email provider webhook HMAC covered the body only. The signature now covers `"<X-Aura-Timestamp>." + body`, the timestamp must be within 5 minutes of server time, and a verified signature may be accepted once (Valkey `SET NX`, 10 min TTL; 409 on replay, 503 if the store is unavailable). The body-only scheme is not accepted: the signing secret and header contract are issued by AURA (`signature_header` in the rotate response, docs/EMAIL.md), so there is no third-party provider that cannot adopt it; provider-specific schemes plug in through `WebhookVerifier`. Tests: `test_webhook_signature_verifier`, `test_postgres_email.py` webhook section.
- Fixed: the SearXNG client validated literal IPs only. The default client is now the guarded client (`build_guarded_client`): every resolved address is checked at connect time and the connection is made to the validated IP; private targets are permitted only when `research_private_search_allowed`, and link-local/metadata/unspecified are refused always. Test: `test_searxng_default_client_pins_and_validates_resolved_addresses`.
- Open: admin SQL functions trust the `p_admin` uuid argument; they rely on the application being the only holder of runtime credentials.
