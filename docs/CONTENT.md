# Content, QA and approvals (AURA-022)

Code: `backend/app/content/`, routes `backend/app/api/routes/content.py`. Policies `content-qa/2026.12-v1`, `content-approval/2026.12-v1`.

## Model

`content_assets` (status draft|in_review|approved|rejected|scheduled|published|archived, qa_status pending|pass|warn|fail, optimistic `version`), immutable `content_versions` (agent|user author, body_hash, normalized_hash), `content_qa_results` (per version), `content_claims` + `claim_evidence` (per version), `approvals`, `policy_decisions`, `content_settings` (tenant `allow_self_approval`, default true). Versions, claims, evidence, approvals and decisions are insert-only for the runtime role. Threads are stored as items joined by a blank line (a `---` line is also accepted on input); each item is checked against the channel limit.

## Feature contract

| Item | Value |
|---|---|
| Roles | read `workspace:read`; edit/submit/archive/generate `workspace:write`; approve/reject `content:approve` (owner, admin, operator); settings `workspace:manage` |
| Entitlements | `content.generations.monthly` (community seed 200), `ai.requests.monthly` |
| Audit | `content.asset.generated`, `content.version.created`, `content.submitted`, `content.approved`, `content.rejected`, `content.approval_denied`, `content.archived`, `content.scheduled`, `content.published`, `content_settings.updated`; same transaction as the change |
| Idempotency | `Idempotency-Key` required on every mutation; replays are detected via the audit event for (action, key); the same key on another asset gives 409 |
| Failure handling | Denied approvals (QA fail, self-approval disabled) persist a deny `policy_decisions` row and audit event, then return 409/403 |
| Export/deletion | All rows cascade with workspace/tenant |

## QA (deterministic, then advisory)

Checks: `length` (mastodon 500 chars, bluesky 300 graphemes, per thread item; long forms 20000), `claims_evidence` (warn by default, fail with the policy flag), `banned_patterns` (fake testimonials, guarantees, impersonation, statistics not found in evidence/profile), `spam_signals` (hashtags >4 warn, >8 fail; caps; links; punctuation), `links` (http/https only, no shorteners; plain http warns), `duplicates` (normalized hash exact = fail; 5-character shingle Jaccard >= 0.9 fail, >= 0.7 warn). Optional `llm_review` (agent `content.reviewer`) can only add a warning. Overall `fail` blocks approval.

## Publishing hand-off

`get_publishable_version(session, tenant_id, workspace_id, asset_id) -> PublishableContent` raises `NotPublishableError` unless status is `approved` (or `scheduled`, for the fire-time re-check), an approval exists for the current version and QA is not `fail`. `mark_scheduled` / `mark_published(session, tenant, workspace, asset_id, version_id, *, actor_user_id, idempotency_key)` require the version to be current and are idempotent per key. Editing is refused for scheduled/published assets.

## HTTP

`POST /products/{p}/content/generate` -> 202 `{run_id}`; `GET /agent-runs/{id}`; `GET /content`; `GET|PATCH /content/{id}`; `POST /content/{id}/submit|approve|reject|archive`; `GET|PUT /content-settings` (PUT carries `expected_version`, 0 creates). All under `/api/v1/tenants/{t}/workspaces/{w}`. Channel/format pairs: mastodon and bluesky accept post|thread; email newsletter|post; blog article|post; generic any (otherwise 422).
