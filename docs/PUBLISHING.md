# Publishing (AURA-023)

Encrypted channel connections, scheduled posting to Mastodon and Bluesky, and metrics collection.
Official APIs only; no browser cookies or scraped sessions.

## Tenancy and ownership

| Aspect | Decision |
|---|---|
| Tenant owner | Organization; every table carries `tenant_id` + `workspace_id` with composite FKs, forced RLS and runtime-role grants. |
| Roles | Connect/remove channels: `channel:manage` (owner, admin). Schedule/cancel: `workspace:write`. List: `workspace:read`. |
| Entitlement | `publications.monthly` (community seed: 300). Reserved before an attempt, committed after success. |
| Metering | Quota reservation + usage event per publication; per-connection Valkey rate limit. |
| Audit | Every mutation and every attempt outcome (`publication.attempt.*`, `publication.policy.*`). |
| Export/deletion | Deleting a channel revokes the remote token where supported, deletes the secret and cancels pending publications. Rows keep history. |
| Profiles | All deployment profiles; no commercial service required. |

## Secret store (ADR-014)

`app/core/secrets.py`: AES-256-GCM envelope encryption. A fresh data key per secret is wrapped by a master key; AAD = tenant id + secret id + purpose.

- `AURA_SECRETS_MASTER_KEYS` JSON map `key_id -> base64(32 bytes)`, `AURA_SECRETS_ACTIVE_KEY_ID`.
- Production without keys fails closed. Development generates an ephemeral key and logs a critical warning (secrets are lost on restart and are not shared between API and worker processes; set real keys for any multi-process dev).
- Rotation: add key, set it active, run `python -m app.cli rotate-secrets` (privileged DB role; re-wraps data keys only), then remove the old key.
- `get_secret` is internal; no route returns secret material. Logs, job payloads and audit rows never contain tokens.
- Vault/KMS: implement the `KeyWrapper` port (`wrap`/`unwrap`/`active_key_id`) and pass it to `SecretStore`; schema is unchanged.

## Connections

- **Mastodon**: `connect` validates the instance URL (https, no credentials/port/path, every resolved IP public), registers an app once per (tenant, workspace, instance, redirect URI) via `POST /api/v1/apps` (client secret in the secret store; `mastodon_apps` is tenant-scoped by design), and returns an authorize URL with PKCE (S256) and a random state. State/PKCE verifier live in Valkey for 10 minutes, bound to tenant, workspace and user; the callback consumes it once, re-checks `channel:manage`, exchanges the code, verifies the account via `verify_credentials` and redirects to `{AURA_CONSOLE_URL}/settings/channels?connected=mastodon` or `?error=<code>`. Scopes: `read:accounts read:statuses write:statuses write:media`. Set `AURA_PUBLIC_API_URL` so the redirect URI is `{AURA_PUBLIC_API_URL}/api/v1/channels/mastodon/callback`.
- **Bluesky**: handle + app password are exchanged once via `createSession`; only the DID and the rotating refresh JWT are stored (encrypted). The app password is never persisted. Each operation refreshes the session (`refreshSession`) under a short Valkey lock and stores the new refresh JWT; failure marks the connection `needs_reauth`.
- Reconnecting the same account updates the existing connection (stable id) and reactivates it.

## Publication lifecycle

`scheduled -> publishing -> published | failed`, plus `blocked` (policy) and `cancelled`. Unique `(channel_connection_id, content_version_id)` makes creation idempotent; a failed/cancelled/blocked row is re-armed by creating it again.

Job `publish.execute` (capability `publishing`) gate order: emergency stop (fails closed) -> connection active -> quiet hours (`AURA_PUBLISHING_QUIET_HOURS`, UTC) -> content still publishable and version unchanged -> text pre-checks (Bluesky 300 graphemes/3000 bytes) -> `publications.monthly` quota -> per-connection rate limit (`AURA_PUBLISHING_RATE_PER_CONNECTION_PER_HOUR`). Deferrals (stop, quiet hours, rate limit, early delivery, provider 429) enqueue a fresh job due later and do not burn attempts except 429, which counts. Transient errors use the job framework backoff; attempts are bounded by `AURA_PUBLISHING_MAX_ATTEMPTS` (6). 401 marks `needs_reauth` and fails the publication.

Duplicates: Mastodon receives `Idempotency-Key` = publication id (thread item n: `<id>:<n>`). Bluesky has no idempotency header; thread progress is stored per item so retries resume, but a crash between a successful `createRecord` and recording its receipt can duplicate that single post.

Threads use `items` from the content module (Mastodon `in_reply_to_id`, Bluesky root/parent refs). Bluesky link facets use UTF-8 byte offsets.

## Metrics

Beat `aura.sweep_metrics` (every 15 min) calls `due_metric_collections` (SECURITY DEFINER, identifiers only) and enqueues `publish.collect_metrics` once per publication per hour for `AURA_METRICS_COLLECTION_DAYS` (7). Values come only from the provider API (Mastodon status counts; Bluesky `getPosts`), stored in `metric_observations` with provenance. Missing fields store nothing. Metrics describe the first item of a thread.

## Content dependency

`app/publishing/content.py` lazily imports `app.content` (`get_publishable_version`, `mark_scheduled`, `mark_published`) and fails closed if absent. Each function is assumed to manage its own tenant transaction.

## Known limitations

- SSRF: DNS is validated before use but not pinned at connect time; use an egress filter for hostile environments.
- Bluesky duplicate window described above; Mastodon idempotency keys are honoured by servers for about an hour.
- No media upload yet (`write:media` scope is requested for later use).
- Mastodon length limits are instance-specific and enforced by the server (permanent `provider_http_422`).

## Engagement inbox (migration 0022)

Read-only collection of mentions, replies, quotes, likes, boosts and follows for the connected Mastodon and Bluesky accounts, shown as the compact Inbox card on the Command Center. Accounts stay in Settings > Channels and the post queue in the Publishing Calendar.

Feature record (AGENTS.md pre-implementation checklist):

- **Tenant owner**: the organization owning the channel; `social_engagements` carries `tenant_id` + `workspace_id`, composite FKs to `workspaces` and `channel_connections`, FORCED RLS with the `aura_runtime` policy, and an `aura_runtime` grant of SELECT/INSERT/UPDATE/DELETE. Cache keys are tenant/workspace namespaced (`socsync`).
- **Roles**: viewer reads inbox and summary; operator and above (`workspace:write`) triage, request a sync and create reply drafts. Connecting or removing accounts still needs `channel:manage`. Personal access tokens do not expose these routes.
- **Entitlements and metering**: none new; replies are drafts, so existing content and `publications.monthly` handling applies only when a reply is later published. Provider reads are bounded: sync interval (`AURA_SOCIAL_SYNC_INTERVAL_SECONDS`, default 300), per-channel minimum interval (30 s), at most `AURA_SOCIAL_SYNC_MAX_PAGES` (3) pages of 40 items, per-tenant batch cap (`AURA_SOCIAL_SYNC_PER_TENANT_BATCH`, 10) for fairness, global batch 200.
- **Official auth only**: Mastodon `GET /api/v1/notifications` with the stored OAuth token (new scope `read:notifications`; existing apps are re-registered on the next connect and existing connections must be reconnected to enable the inbox. Until then the channel records `missing_scope` and publishing is unaffected); Bluesky `app.bsky.notification.listNotifications` with the rotating session. All traffic uses the SSRF-guarded client.
- **Untrusted content**: third-party text is stripped of markup, control and bidirectional characters, bounded to 1000 characters, stored and rendered as plain text; links are https only. It is never fed to an agent, never copied into drafts and never treated as an instruction.
- **Audit**: `social.inbox.synced|sync_failed|sync_rate_limited|sync_auth_failed|sync_requested`, `social.engagement.new|handled|archived|reply_drafted`, plus `content.asset.social_reply_drafted`.
- **Failure handling**: emergency stop (`publishing` or `all`, fail closed on unknown state) halts sync before any provider call; 429 stores a per-channel backoff; 401 marks `needs_reauth`; 5xx/network use the job framework's bounded retries (3); other errors are recorded on the channel without retry storms. Upsert is idempotent on `(channel_id, external_id)`; triage state is never overwritten.
- **Replies**: `POST .../social/inbox/{id}/reply-draft` creates an ordinary content draft (`author_type=user`, provenance `social_reply:<id>`) that goes through QA, review/approval and the normal publication pipeline. Scheduling that content on the same channel snapshots the provider reply reference into `publications.reply_to` (Mastodon `in_reply_to_id`, Bluesky root/parent refs); a published reply marks the engagement handled. No route posts without approval.
- **Export/deletion**: included in the tenant export bundle (`social_engagements`, without provider references); removed with the workspace/tenant (cascade) and deleted when its channel is disconnected, so third-party text lives only while the account is connected.
- **Deployment profiles**: all profiles (cloud, self-host, local); sync can be disabled with `AURA_SOCIAL_SYNC_ENABLED=false`. Beat task `aura.sync_engagement` enqueues `social.sync` jobs (capability `publishing`).

Endpoints under `/tenants/{t}/workspaces/{w}/social`: `GET /inbox` (filters `status`, `channel_id`, `kind`; cursor pagination via `X-Next-Cursor`), `GET /summary`, `POST /inbox/sync` (202, Idempotency-Key, one per workspace per 30 s), `POST /inbox/{id}/status` (`expected_version`), `POST /inbox/{id}/reply-draft`.
