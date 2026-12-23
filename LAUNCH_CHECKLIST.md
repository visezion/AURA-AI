# Launch Checklists

Status: DRAFT, 2026-12-23. All boxes are unchecked: none is claimed done. Tick a box only with evidence recorded in `TESTING.md` or the linked doc.

Legend: [Owner] needs the owner; [Agent] AURA/engineering can do and record.

## A. Private beta (10-20 invited users)

### Security
- [ ] [Agent] CI green on the pushed main; run id recorded (`FEATURES.md` still lists rows "awaiting first CI run").
- [ ] [Agent] Live suite run on the deployed server (`scripts/ops/run-live-tests-docker.sh`) [Owner approval needed per `HANDOVER.md`].
- [ ] [Agent] Cross-tenant denial tests pass for database, cache, object storage, workers, search and APIs (`AGENTS.md` requirement).
- [ ] [Owner] Decision on `--grant-platform-admin` and `--lock-bootstrap`.
- [ ] [Agent] Remaining items in `SECURITY.md` reviewed; no open critical/high finding.
- [ ] [Owner] Production secrets generated (`scripts/ops/generate-secrets.sh`), not in source control; master key backup stored off-host.
- [ ] [Agent] TLS via Caddy on a real domain; metrics endpoint not publicly exposed.
- [ ] [Agent] MFA enforced at Keycloak verified for a fresh user (`IDENTITY.md`).

### Privacy and legal
- [ ] [Owner] Fill placeholders in `docs/legal/*` (legal name, jurisdiction, contact).
- [ ] [Owner] Beta terms shown to users; drafts labelled as drafts until lawyer review. For a limited beta the owner decides whether lawyer review is required first.
- [ ] [Agent] Data export verified end to end (owner tenant export bundle excludes secrets) and contact export/erase verified.
- [ ] [Agent] Tenant deletion procedure rehearsed on a throwaway org, including object-storage prefix purge.
- [ ] [Owner] Retention setting for audit events chosen (default behaviour documented in `docs/legal/PRIVACY_POLICY.md`).

### Reliability
- [ ] [Agent] Backup + restore drill passes (`scripts/ops/backup-restore-drill.sh`); elapsed time recorded against RPO 24h / RTO 4h targets (`DISASTER_RECOVERY.md`).
- [ ] [Owner] Backups encrypted and copied off-host on a schedule (not automated by the repo).
- [ ] [Agent] Monitoring profile running; alert rules loaded.
- [ ] [Owner] Alert route assigned (no Alertmanager route is provisioned; `OPERATIONS.md`).
- [ ] [Agent] Load test within thresholds (`scripts/ops/load-test.sh`).
- [ ] [Agent] Rate limits active; Valkey outage behavior understood (production fails mutating requests with 503).

### Product readiness
- [ ] [Owner] Real Mastodon/Bluesky account connected and one post published and measured.
- [ ] [Owner] SMTP relay and sender identity configured; test email delivered; unsubscribe verified.
- [ ] [Agent] Emergency stop tested (tenant and platform).
- [ ] [Agent] Local model quality reviewed on real content; BYO API key path tested.
- [ ] [Agent] MCP tested with one real external client before documenting it as working.

### Support and operations
- [ ] [Owner] Support channel and response expectation defined (for beta: best effort, stated plainly).
- [ ] [Owner] Named incident owner. Severity definitions from `OPERATIONS.md` adopted.
- [ ] [Agent] Abuse handling: tenant suspend via platform admin works; process for reports documented in `docs/legal/ACCEPTABLE_USE_POLICY.md`.
- [ ] [Owner] Beta invitation list consists only of people who opted in or were personally invited.
- [ ] [Agent] Feedback intake recorded in `CUSTOMER_FEEDBACK.md`.

### Billing in beta
- [ ] [Owner] Decide beta is free; billing disabled (`AURA_BILLING_ENABLED=false`; self-host never needs it).

## B. Public launch

Everything in A, plus:

### Billing
- [ ] [Agent] Stripe TEST mode lifecycle verified: checkout, webhook signature, `invoice.paid`, `invoice.payment_failed` -> grace -> suspended -> recovery, cancel -> downgrade; recorded in `TESTING.md`.
- [ ] [Owner] Tax, refunds, regional availability decided (blocked in `BILLING.md`).
- [ ] [Owner] Prices approved from measured costs (`OPERATING_COSTS.md`, `COMMERCIALIZATION_PLAN.md` section 5).
- [ ] [Owner] Live Stripe keys entered by the owner only. Live mode switch is an explicit owner approval (D4). Agents never do it.
- [ ] [Agent] Webhook receipt and processing monitored; reconciliation procedure written.

### Legal
- [ ] [Owner] Terms, Acceptable Use, Privacy and Data Processing reviewed by a qualified lawyer; draft banners removed only after that.
- [ ] [Owner] Sub-processor list matches the actual configured services at launch.
- [ ] [Owner] No SOC 2, ISO or GDPR-compliance claims on the website unless evidenced.

### Public surfaces
- [ ] [Owner] Website live on the production domain, plans page matches seeded plans, claims match `docs/marketing/AURA_AI_PROFILE.md`.
- [ ] [Owner] Status page URL configured (`VITE_STATUS_URL`) and an incident communication template agreed.
- [ ] [Agent] Newsletter form tested with double opt-in end to end.
- [ ] [Owner] Public launch go/no-go (D5) recorded in `COMMERCIALIZATION_PLAN.md`.

### After launch (first 7 days)
- [ ] Daily check of alerts, dead letters, backup age, certificate expiry.
- [ ] Record first-week metrics in `BUSINESS_METRICS.md` and `WEEKLY_GROWTH_REPORT.md`.
- [ ] Post-incident note for any severity-1/2 event.
