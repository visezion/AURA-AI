# Data Processing Addendum (outline)

> **Draft — requires review by a qualified lawyer before publication.** Not legal advice and not an executed agreement. It describes the processing the software performs so counsel can complete a proper addendum. It does not claim GDPR or any other compliance or certification. Bracketed items are placeholders.

Parties: Customer ("Controller") and [Company legal name], [Jurisdiction] ("Processor")
Contact: [Contact email]

## 1. Subject matter and duration
Processing of Customer Data to provide AURA AI for the term of the agreement and the deletion period in section 9.

## 2. Nature and purpose
Storing, retrieving, analyzing with AI, drafting, scheduling and publishing marketing content; sending consented email; recording usage, audit and security events. Customer instructions are given through the product's configuration and use.

## 3. Categories of data and data subjects
- Data subjects: Customer's members, Customer's contacts and leads, visitors to Customer's tracked sites.
- Data: names, email addresses, roles, lead pipeline data, content and knowledge text, consent evidence, analytics events (no raw IP or user agent), channel account identifiers.

## 4. Processor obligations (as implemented)
- Process on documented instructions only.
- Tenant isolation: organization is the tenant boundary and workspace the operational child boundary; no tenant record or job is unscoped; database row-level security is forced for the runtime role.
- Confidentiality: platform administrators see operational metadata only. Access to tenant content requires a time-bounded, owner-approved support grant, which is audited. [Support procedure and personnel confidentiality terms: TBD.]
- Security measures: see Privacy Policy section 3 and the project `SECURITY.md`. Secrets are envelope-encrypted; tokens stored as keyed digests; audit events record sensitive actions.
- Assistance: tenant export bundle and per-contact export and erasure support access and deletion requests.
- Breach notification: [timeline and process: TBD by counsel; incident process in `OPERATIONS.md` is a draft].

## 5. Sub-processors
Only components configured for the Customer's deployment are sub-processors. Candidates are listed below; [the actual list for the hosted service is TBD by owner and must be empty of anything not in use]:

| Component | Role | Chosen by |
|---|---|---|
| Keycloak (self-hosted) | identity | deployment |
| PostgreSQL, Valkey, object storage | storage | deployment |
| SMTP relay | email delivery | Customer |
| Stripe | payment processing (cloud SaaS with billing only) | deployment, if enabled |
| AI providers | model inference | Customer (own keys) or [managed: not offered yet] |
| SearXNG, ClamAV | optional search and scanning | deployment |

Changes to the list: [notice mechanism: TBD].

## 6. AI-provider data flows
Data sent to a model is controlled by the Customer's provider choice and data-classification policy: restricted data can go only to local models; redaction applies before non-local routing. Request records store hashes and token counts, not prompt or response text.

## 7. International transfers
[TBD by counsel; depends on hosting location and chosen providers.]

## 8. Audits
[Audit rights and evidence: TBD. No third-party certification is claimed.]

## 9. Return and deletion
- Export: organization owner export bundle on request or through the product.
- Deletion: an operator removes the organization record, which cascades through tenant relational data; stored objects are purged by tenant prefix; platform user identities are separate and handled by a privacy workflow. Cache entries expire. Backups expire per the backup retention period. [Deletion SLA and backup retention: TBD.]
- Audit events are purged by the organization's retention setting.

## 10. Liability and governing law
[To be drafted by counsel for [Jurisdiction].]
