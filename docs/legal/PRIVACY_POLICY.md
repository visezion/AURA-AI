# Privacy Policy

> **Draft — requires review by a qualified lawyer before publication.** Not legal advice. This describes the software's actual data handling as documented in the repository (`TENANCY.md`, `SECURITY.md`, `COMPLIANCE.md`, `docs/ANALYTICS.md`, `docs/EMAIL.md`). It makes no claim of GDPR, SOC 2, ISO or other compliance or certification. Bracketed items are placeholders.

Effective date: [Effective date]
Controller / provider: [Company legal name], [Registered address], [Jurisdiction]
Privacy contact: [Contact email]

## 1. Who this covers
- Visitors to our website.
- Users of AURA AI (our customers' members).
- Contacts that customers add to their own lists (for those, the customer is the controller and we act as processor; see the Data Processing draft).

## 2. Data we handle
| Category | Examples | Purpose |
|---|---|---|
| Account data | email, display name, identity-provider subject, membership and role | sign-in, access control |
| Customer content | product information, knowledge sources, drafts, approved content, campaigns, leads, contact lists | provide the service |
| Operational records | audit events, job records, usage metering, AI request ledger (hashes, token counts, route explanation; prompt and response text are not stored) | security, billing, quotas, troubleshooting |
| Channel credentials | tokens for connected channels, SMTP password | publish and send on the customer's behalf |
| Billing references | provider customer/subscription/invoice ids (card data is never stored by AURA AI) | billing, only if billing is enabled |
| Website analytics | page path, referrer host, UTM fields, daily hashed visitor id | measure our own site |
| Security events | login/session events | protect accounts |

## 3. How it is protected
- Tenant isolation: each organization's records are scoped by tenant and protected with database row-level security, plus scoped cache keys, object paths and job envelopes. Cross-tenant denial is tested; some test suites are still being run (see project documentation for current status).
- Secrets: channel tokens and similar secrets are envelope-encrypted (AES-256-GCM) and never returned by the API or written to logs. Personal access tokens are stored only as keyed digests.
- Sign-in: via an OpenID Connect identity provider; authenticator-app MFA is configured in the self-hosted Keycloak profile.
- Encryption in transit: TLS in the production deployment profile.
- Logs redact bearer tokens, JWTs and secret-named fields.

## 4. Website analytics
Our built-in analytics sets no cookies, stores no raw IP address or user agent, honors Do Not Track and Global Privacy Control by dropping events, and uses a visitor hash with a daily-rotating salt that is discarded, so visits cannot be linked across days. Raw events are kept for the configured retention period (default 90 days, adjustable 7 to 730); aggregates are kept. [Confirm our own site's setting: TBD.]

## 5. Email and newsletters
We email only people who consented (double opt-in) or who are existing customers about the service. Every message carries an unsubscribe link and supports one-click unsubscribe. A keyed hash of an unsubscribed address is kept so we do not email it again. Consent records store the form, consent text version, a truncated IP prefix and a user-agent hash, not the full IP or user agent.

## 6. AI processing
Content you submit to AI features is sent to the AI provider you configure (a local model on your deployment, your own API key with a provider, or a client you connect). Policy settings can limit which data classes may leave a local model, and common sensitive patterns are redacted before routing to non-local providers. We do not choose a provider for you unless you use a managed option. [Managed AI: not offered yet; provider list TBD.] Provider handling of data is governed by that provider's terms.

## 7. Sub-processors and recipients
Only services actually configured for a deployment are used. Possible components: self-hosted Keycloak (identity), PostgreSQL and Valkey (data stores), optional SMTP relay chosen by the customer, optional Stripe (payments), optional AI providers chosen by the customer, optional search (SearXNG) and virus scanning (ClamAV). [Current list for our hosted service: TBD by owner; none should be listed until confirmed in use.]

## 8. Retention
- Audit events are purged in batches according to each organization's retention setting; a summary event is written. [Default period: TBD by owner.]
- Analytics raw events and click records follow the retention above.
- Archived workspaces and products remain until the organization is deleted.
- Backups retain data until the backup expires; deletion does not immediately remove it from backups. [Backup retention period: TBD.]

## 9. Your rights and how to exercise them
- Export: organization owners can export their organization's data bundle (secrets, token hashes and sessions are excluded).
- Contacts: a contact's data can be exported and erased; erasure deletes the contact and dependent records and keeps only the keyed suppression hash.
- Deletion of an organization is an operator procedure that cascades through tenant data and purges stored objects. [Request process and timing: TBD.]
- Rights under your local law (access, correction, objection, complaint to a regulator): [to be completed by counsel for [Jurisdiction]]. Contact [Contact email].

## 10. International transfers, children, changes
[International transfer mechanism: TBD by counsel.] The service is not directed to children. [Change notification process: TBD.]
