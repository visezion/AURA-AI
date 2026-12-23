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
