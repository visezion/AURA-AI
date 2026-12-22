# Initial threat model

Status: Phase 1 baseline  
Method: STRIDE-oriented data-flow review  
Date: 2026-12-22

## Protected assets

Credentials and refresh tokens, tenant identity and membership, entitlements, product knowledge, unpublished content, personal/lead data, consent records, provider requests, publishing authority, audit history, usage and billing state are protected assets.

## Data classification

| Class | Examples | Default egress |
|---|---|---|
| Public | Published product pages and approved public content | Allowed only to approved tools/providers |
| Internal | Draft strategies, operational metrics and nonpublic prompts | Private/local routes; cloud only by explicit policy |
| Confidential | Unpublished product data, customer records and private analytics | Denied to external AI by default |
| Restricted | Credentials, tokens, password material and security recovery data | Never placed in prompts; secret broker only |

## Priority abuse cases and controls

| Threat | Boundary | Required prevention/detection | Residual status |
|---|---|---|---|
| Stolen session impersonates an operator | Browser/control API | Secure cookies, rotation, MFA/OIDC option, CSRF strategy, audit and revocation | Open; auth not implemented |
| Cross-product identifier manipulation exposes data | API/data store | Scope derived from authorization context, composite constraints, negative isolation tests | Open |
| Tenant context is absent, forged or retained on a pooled connection | API/data store | Server-resolved context, transaction-local setting, restricted role, forced RLS and pool-reuse tests | Open |
| Worker/cache/object/vector namespace collides across tenants | Async/data services | Immutable tenant task envelopes, namespaced keys/paths and negative conformance tests | Open |
| Forged billing webhook grants an entitlement | Billing boundary | Raw-body signature, replay window, idempotent receipt and provider reconciliation | Open |
| Imported content injects instructions into an agent | Ingestion/agent | Untrusted-content labeling, instruction/data separation, tool policy and approval | Open |
| Agent leaks a credential in a prompt or log | Agent/gateway/telemetry | Opaque references, redaction, restricted fields and canary tests | Open |
| SSRF through a custom provider or source URL | API/outbound network | URL parser, allow-list, DNS/IP validation, redirect recheck and egress firewall | Open |
| Retry publishes or bills twice | Workflow/adapter | Idempotency key, attempt ledger, bounded retry and receipt reconciliation | Open |
| Unknown subscription allowance creates charges | Gateway/provider | Fail-closed cost eligibility and disabled pay-as-you-go in strict mode | Open |
| Malicious operator bypasses approval | Policy/publishing | Server-side policy decision, separation of duties and tamper-evident audit | Open |
| Poisoned metrics manipulate optimization | Analytics | Source authentication, provenance, anomaly checks and immutable raw observations | Open |
| Dependency or image compromise executes code | Build/runtime | Lock files, trusted registries, SBOM, signature/digest policy and scanning | Open |
| Unbounded job exhausts compute/storage | Workflow/runtime | Per-run budgets, queue quotas, timeouts, retention and emergency stop | Open |
| Backup leaks restricted data | Storage/backup | Encryption, scoped access, retention and restore audit | Open |

## Security gates before external action

No publishing, messaging, provider call or account mutation may be enabled until authentication, authorization, product scoping, policy evaluation, idempotency, audit logging and emergency suspension are implemented for that path. Live credentials are prohibited in local simulated tests.

