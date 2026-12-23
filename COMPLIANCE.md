# Privacy and Compliance Requirements

Status: Capability baseline; no certification or compliance claim  
Last updated: 2026-12-22

AURA AI will provide controls needed to support privacy obligations, including data inventory, purpose/consent records, access, correction, export, deletion, retention, processor records, breach-response evidence and regional configuration. Applicability and legal sufficiency require qualified review for each operating region and customer contract.

## Required capabilities

- Tenant-accessible export and deletion workflows with authorization, status and audit trail.
- Configurable retention by data class, tenant contract and legal hold.
- Consent and suppression records for communications.
- Data-processing location and AI-provider egress policy.
- Subprocessor and external integration inventory.
- Administrative-access justification and customer-data access audit.
- Privacy-aware telemetry and log redaction.
- Backup expiration behavior documented for deletion requests.
- Responsible-AI policies for factual claims, prohibited automation and human escalation.

Do not claim GDPR compliance, SOC 2, ISO certification or another legal/security status without a completed formal assessment and current evidence.


## Analytics (first-party)

The built-in web analytics sets no cookies, stores no raw IP address or user agent, honors Do Not Track and Global Privacy Control by dropping events, hashes visitors with a daily-rotating discarded salt (no cross-day or cross-site linkage), keeps raw events only for the per-site retention period (default 90 days) and removes site data on deletion. This is a capability description, not a legal conclusion; see docs/ANALYTICS.md.

## Email communications

Newsletter and lead email is consent-based only (double opt-in or attested import with re-confirmation), with immutable tenant-wide suppression, RFC 8058 one-click unsubscribe, contact export and erasure that keeps only a keyed suppression hash. See `docs/EMAIL.md`. This is a control set, not a legal compliance claim; sender identity, postal address and regional rules need review per customer.
