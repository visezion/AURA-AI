# Disaster Recovery

Status: Requirements baseline; no recovery drill completed  
Last updated: 2026-12-22

## Planning objectives

MVP planning targets are a 24-hour recovery point and 4-hour recovery time for PostgreSQL and tenant object data. Paid/enterprise plans may define stronger objectives only after infrastructure and drills prove them.

## Backup scope

- PostgreSQL data, roles/policy definitions and migration state.
- Object storage and metadata.
- Encrypted configuration and recoverable secret-backend material.
- Deployment manifests, image references, DNS/TLS configuration and monitoring rules.
- Audit evidence required to reconstruct sensitive operations.

Backups are encrypted, access-controlled, integrity-checked, retained by policy and separated from the primary failure domain. A backup is not considered successful until restoration is tested.

## Recovery procedure requirements

Declare incident and freeze unsafe writes; identify a clean recovery point; restore infrastructure, database and objects; rotate exposed credentials; run migrations only under an approved plan; verify tenant isolation, counts, checksums and application health; reconcile external provider events; document data loss and return to service through an approval gate.

Tenant export/deletion and backup retention may conflict; the applicable policy and delayed backup expiry must be documented. Exact commands, owners and evidence locations will be added when the deployment profile is implemented.

