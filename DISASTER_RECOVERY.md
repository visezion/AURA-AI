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

## Backup and restore tooling (implemented, unexercised)

Scripts under `infrastructure/backup/` run from the repository root on the Compose host:

| Script | Purpose |
|---|---|
| `pg_backup.sh [dir]` | `pg_dump --format=custom` of the live database, SHA-256 file and `pg_restore --list` integrity check. |
| `pg_restore_verify.sh <dump>` | Restores into a scratch database (never the live one), prints the Alembic revision, tenant counts, forced-RLS table count and policy count, fails if RLS did not survive, then drops the scratch database. |
| `objects_backup.sh [dir]` | Archives the `object-data` volume (local adapter) or mirrors the S3 bucket with the AWS CLI (`AURA_STORAGE_BACKEND=s3`), with checksums. |

Operating rules: schedule `pg_backup.sh` at least daily to meet the 24-hour recovery point; run `pg_restore_verify.sh` after every backup in staging and at least weekly in production; encrypt archives and copy them off-host before counting them as backups; take object backups in the same window as database backups so `stored_objects` rows and blobs stay consistent (rows whose blob is missing fail closed as unservable). Tenant deletion removes rows by cascade and blobs through `StoragePort.delete_prefix("t/{tenant}/")`; backups retain the data until expiry per the retention policy. No restore drill has been run; the RPO/RTO targets stay unproven until one is recorded.

### Restore drill on the server

`scripts/ops/backup-restore-drill.sh [dir]` chains the steps above on a deployed stack: it reads the Alembic head from the deployed code, runs `pg_backup.sh`, restores into the scratch database `aura_restore_check`, runs `pg_restore_verify.sh` with `AURA_EXPECT_ALEMBIC_HEAD` (fails if the backup is not at head, or RLS/policies are missing) and drops the scratch database on exit. The live database is only read by `pg_dump` and two count queries. The verified dump is kept by default (`AURA_DRILL_KEEP_DUMP=0` deletes it); encrypt it and copy it off-host. The script prints the elapsed time: record it as the measured restore figure for the RPO/RTO targets. The Keycloak database and `ollama-data` are not covered by it.
