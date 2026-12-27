# AURA production deployment (24/7, no PC involved)

Target: one Ubuntu 24.04 server (4 GB RAM, 2 vCPU, 40 GB disk is comfortable), a domain with an A record pointing at it,
ports 80, 443/tcp and 443/udp open. Everything below runs in Docker Compose from `web/`.

## Stack

| Service | Image | Limits | Purpose |
|---|---|---|---|
| `db` | `postgres:18-alpine` | 1 CPU, 1 GB | PostgreSQL, volume `dbdata`, `pg_isready` health check |
| `web` | `aura-web:<tag>` (target `runtime`) | 1 CPU, 1 GB | Next.js standalone, non-root, runs migrations, health `/api/health?live=1`, `AURA_INPROCESS_WORKER=false` |
| `worker` | `aura-worker:<tag>` (target `worker`) | 2 CPU, 1.5 GB | queue, scheduler, autopilot, publishing, FFmpeg renders |
| `caddy` | `caddy:2-alpine` | 0.5 CPU, 256 MB | automatic HTTPS for `AURA_DOMAIN`, zstd/gzip, HSTS (other security headers come from the app) |
| `backup` | `postgres:18-alpine` | 0.5 CPU, 256 MB | daily `pg_dump` + assets tarball into volume `backups`, keeps `BACKUP_KEEP` |
| `ollama` | optional (`--profile local-ai`) | | free local AI |

`web` and `worker` share the volume `appdata` mounted at `/data` (`AURA_DATA_DIR`): generated creative assets live in
`/data/assets/<orgId>/`. Both images contain `ffmpeg`. All services restart `unless-stopped`; Docker starts on boot, so the stack
returns after a reboot without anyone logging in. Container logs rotate (10 MB x 5).

Row-level security: web and worker run with `AURA_RLS=on`. `DATABASE_URL` may point at the bundled superuser `aura`, because the
app switches each connection to the restricted role `aura_app` (set up by the RLS migration; confirm against `src/db/index.ts`
and migration 0006 once merged). The `backup` service connects as `aura` (superuser, so RLS does not hide rows from `pg_dump`).
If you instead point `DATABASE_URL` directly at a non-superuser, make sure that role is allowed to `SET ROLE aura_app`.

## One-line install (any Linux server)

```bash
# public repository
curl -fsSL https://raw.githubusercontent.com/visezion/AURA-AI/main/install.sh | sudo bash -s -- --domain aura.example.com
# private repository (fine-grained token, read-only Contents)
TOKEN=github_pat_xxx; curl -fsSL -H "Authorization: token $TOKEN" https://raw.githubusercontent.com/visezion/AURA-AI/main/install.sh | sudo bash -s -- --domain aura.example.com --token "$TOKEN"
```

`install.sh` (repository root) installs git/Docker if missing, clones or updates `/opt/aura`, opens 80/443 (ufw/firewalld) and runs `web/scripts/deploy.sh`. The GitHub token is passed per git command and never written to disk. Re-run to update. The manual steps below remain valid.

## First install

```bash
git clone <repo> /opt/aura && cd /opt/aura/web
./scripts/deploy.sh --domain aura.example.com          # add --secrets to keep secrets in files instead of .env
```

`deploy.sh` checks prerequisites, prints the official Docker install steps if Docker is missing (it never pipes a download
into a shell), creates `.env` from `.env.example` with generated `POSTGRES_PASSWORD`, `AURA_SECRET_KEY` and `METRICS_TOKEN`
(`openssl rand`), builds, starts, waits for `/api/health`, and prints the one-time setup token. Re-running it is safe: existing
values are never overwritten. `.env` and `secrets/` are git-ignored and mode 600. Then open `https://<domain>/setup`.

**Back up `.env` (or `secrets/`) to a password manager immediately.** Without `AURA_SECRET_KEY` the database backups cannot
decrypt saved AI keys, connector tokens and 2FA secrets.

## Plain HTTP (private network)

On a machine shared with other web apps, or reached only over a LAN or VPN (for example Tailscale), AURA can serve
plain HTTP on any free port, without a certificate:

```bash
curl -fsSL https://raw.githubusercontent.com/visezion/AURA-AI/main/install.sh   | sudo bash -s -- --domain 100.91.192.95 --http-port 8180 --https-port 8543 --http-only
```

`--http-only` is saved in `.env` (`AURA_HTTP_ONLY=true`, Caddy uses `Caddyfile.http`, cookies drop the Secure flag,
`AURA_PUBLIC_URL` becomes `http://…:8180`) and is kept by later updates. Passwords and sessions then cross the network
unencrypted, so use it only on a private network or behind a proxy or tunnel that adds HTTPS (Nginx Proxy Manager,
Cloudflare Tunnel). Re-run with `--https` to switch back.

## Secrets: `.env` or files

- Default: `AURA_SECRET_KEY` and `POSTGRES_PASSWORD` in `.env`.
- Files (Docker secrets): `docker compose -f docker-compose.yml -f docker-compose.secrets.yml up -d`. Create
  `secrets/postgres_password` (`openssl rand -hex 24`, hex only because it goes into the connection URL) and
  `secrets/aura_secret_key` (`openssl rand -base64 48`). The app reads `AURA_SECRET_KEY_FILE` (`src/server/crypto.ts`; file wins, whitespace trimmed);
  `scripts/docker-entrypoint.sh` builds `DATABASE_URL` from `POSTGRES_PASSWORD_FILE`; Postgres reads `POSTGRES_PASSWORD_FILE` natively.
  Leave the plain variables empty in `.env`. Use the same `-f` pair for every later `docker compose` command (or set `COMPOSE_FILE=docker-compose.yml:docker-compose.secrets.yml` in `.env`).
- `deploy.sh --secrets` does the above for you.

## Image tags, upgrade and rollback

Images are named `aura-web:${AURA_IMAGE_TAG:-local}` and `aura-worker:${AURA_IMAGE_TAG:-local}`; `/api/health` reports the tag as `version`.

Upgrade:
```bash
cd /opt/aura/web
docker compose exec backup /scripts/backup-run.sh        # 1. backup (database + assets)
git fetch && git checkout <new-version-tag-or-commit>
echo "previous tag: $(grep ^AURA_IMAGE_TAG .env)"         # 2. note it; the old images stay on disk
sed -i 's/^AURA_IMAGE_TAG=.*/AURA_IMAGE_TAG=2026.12.2/' .env
docker compose build                                      # 3. build the new tag (old tag untouched)
docker compose up -d                                      # 4. web starts first and migrates once (DB_AUTO_MIGRATE=true); the worker waits for web healthy
docker compose ps && curl -fsS https://<domain>/api/health   # 5. healthy + worker heartbeat fresh
```
Never prune images until the new version has run a day (`docker image prune` without `-a` keeps tagged images).

Rollback, code only (migration was additive or none): set `AURA_IMAGE_TAG` back to the previous tag, `docker compose up -d`.
The old images are still local, so no rebuild is needed. Migrations here are forward-only and additive; older code ignores new columns/tables.

Rollback with a migration to revert: the schema must go back too, so restore the pre-upgrade dump.
```bash
sed -i 's/^AURA_IMAGE_TAG=.*/AURA_IMAGE_TAG=<previous>/' .env
docker compose stop web worker
docker compose exec -T backup sh -c 'ls -1t /backups/aura-2*.dump | head -3'   # pick the pre-upgrade dump
docker compose cp backup:/backups/aura-<stamp>.dump ./backups/                # or use the host backups dir
./scripts/restore.sh backups/aura-<stamp>.dump --yes                          # drops and restores; starts web+worker
```
Anything written after the dump is lost (leads, approvals), so prefer code-only rollback unless the migration is the problem.
If the generated assets must also be rolled back: `docker run --rm -v aura_appdata:/data -v aura_backups:/b alpine sh -c 'rm -rf /data/assets && tar -xzf /b/aura-assets-<stamp>.tar.gz -C /data'`.

## Backups

The `backup` service writes `aura-<UTC>.dump` and `aura-assets-<UTC>.tar.gz` to volume `backups` daily at `BACKUP_HOUR_UTC`
(default 03:00), plus one shortly after start when the newest dump is over 24 h old. It keeps `BACKUP_KEEP` (14) of each.
Run on demand: `docker compose exec backup /scripts/backup-run.sh`. Copy off the server: either set `BACKUP_UPLOAD_CMD`
to a command available **inside the backup container** (the postgres alpine image has `wget`/`scp`-less busybox only; mount a
script and credentials with a compose override), or, simpler, pull from the host:
`docker run --rm -v aura_backups:/b -v "$PWD/backups:/out" alpine cp -a /b/. /out/` then rclone/scp from the host cron.
A backup that lives only on the same disk does not survive disk loss. See OPERATIONS.md for the restore drill.

## Moving to a new server (Settings › Backup & move)

For moving everything (for example from a test server to a live server with a public domain) without the command line:

1. Install Aura on the new server with its domain (`install.sh --domain your-domain.com`; it also installs the updater),
   finish `/setup` with any password, and update it to the same or a newer release than the old server.
2. Old server, as the server owner (owner of the first organization): Settings › Backup & move › **Make backup**, then
   **Download** with a passphrase (12+ characters). Tick "Pause Aura on this server" when moving, so both servers never post.
3. New server: Settings › Backup & move › upload the `.aura` file, enter the passphrase, type REPLACE.
4. Sign in on the new server with the old server's account. Switch the old server off once the new one works.

The `.aura` file is one AES-256-GCM stream (scrypt key from the passphrase) holding a `pg_dump` of the whole database,
`/data/assets` and the old `AURA_SECRET_KEY`, so saved account keys decrypt and signed unsubscribe links keep working. The
host half is `scripts/migrate-host.sh`, started by the updater unit through `.update/request.json` (`"action": "export"` or
`"restore"`). A restore first saves `update-backups/before-restore-<stamp>.dump` and `env-before-restore-<stamp>`, then
drops and recreates the database, loads the dump, writes the old key into `web/.env` (and `secrets/aura_secret_key` when
present), restarts web and worker, and waits for `/api/health`; on any failure it puts the safety copy and `.env` back.
Progress: `.update/migrate/status.json` and `host.log`. A backup from a newer Aura (more migrations) is refused.

## Monitoring

- Uptime monitor (UptimeRobot, Better Stack, Uptime Kuma): `https://<domain>/api/health`, expect 200. It returns 503 when the
  database is down, migrations are missing, the worker heartbeat is older than 2 minutes, or the oldest runnable queued job is older than 30 minutes.
  Body: `{ok, version, checks:{database,migrations,worker,queue}, workerAgeSeconds, queueOldestPendingSeconds}`; no secrets or tenant data.
  `/api/health?live=1` checks only database and migrations (used by Docker and Caddy so web never waits on the worker).
- Metrics: set `METRICS_TOKEN`; `GET /api/metrics` with `Authorization: Bearer <token>` returns Prometheus text:
  `aura_jobs{kind,status}`, `aura_queue_oldest_pending_seconds`, `aura_worker_heartbeat_age_seconds{worker}`,
  `aura_worker_jobs_done_total{worker}`, `aura_ai_spend_today_micros` (aggregate), `aura_up`. Unset token = 404. Caddy answers 404 for
  this path publicly; scrape it on the Docker network (`http://web:3000/api/metrics`), e.g. a Prometheus container joined to the compose network,
  or `docker compose exec web wget -qO- --header "Authorization: Bearer $METRICS_TOKEN" http://127.0.0.1:3000/api/metrics`.
  Suggested alerts: `aura_up == 0`, `aura_queue_oldest_pending_seconds > 900`, `max(aura_worker_heartbeat_age_seconds) > 120`, `increase(aura_jobs{status="dead"}) > 0`.
- Disk: watch `docker system df` and the age of the newest dump.

## Security scanning

CI runs `pnpm audit --prod --audit-level high` (job `audit`, weekly and on every push/PR) and Dependabot (`.github/dependabot.yml`)
opens weekly PRs for npm, the Dockerfile base images and GitHub Actions. High/critical blocks that job only; moderate and low arrive as PRs.
Locally: `pnpm audit --prod`.

## Performance baseline

`node scripts/perf.mjs https://<domain> --requests 200 --concurrency 10 --slug <published-page-slug>` (no dependencies). Run it against your own
server only. Compare p95 after upgrades. Dev-mode numbers are not meaningful for production sizing.

## Recovery behaviour (what happens when things fail)

| Failure | Behaviour | Code |
|---|---|---|
| Server/container restart or crash mid-job | Jobs hold a lease (`lease_until`) renewed by heartbeats. After a crash the lease expires, and every worker's housekeeping (15 s) requeues the job (or dead-letters it past `max_attempts`). Clean `SIGTERM` waits `WORKER_GRACE_MS` for running jobs. | `src/server/jobs/queue.ts` `claimNext`, `heartbeat`, `recoverExpired`; `worker.ts` `run`, `stop`; `src/worker/main.ts` |
| Duplicate work after retry/restart | Jobs carry `idempotency_key` (unique index; second enqueue is a no-op); recurring schedules are keyed per slot so a restart does not double-schedule. | `queue.ts` `enqueue`; `worker.ts` `scheduleRecurring` |
| Retries | Exponential backoff with jitter (30 s up to 1 h), non-retryable errors dead-letter at once. | `queue.ts` `backoffSeconds`, `fail` |
| Internet lost | Connector calls time out and raise `ConnectorError(retryable=true)`; the job is rescheduled with backoff, nothing is lost. 429/5xx are retryable, 401/403 are not. | `src/server/connectors/http.ts`, `connectors/types.ts` |
| Publish outcome unknown (timeout after sending) | `ConnectorError.unknownOutcome`: the publisher does not blindly repost; it looks the post up by idempotency token when the connector supports it, otherwise it marks the action for a person to verify. | `src/server/agents/publishing.ts` (`unknownOutcome` branches) |
| AI provider down or out of budget | The gateway tries the primary then the fallback model; on total failure or budget refusal it returns `{ok:false, reason}` and records a `blocked`/`error` usage row. Agent runs are marked blocked with the reason instead of retrying forever; budget is reserved before each paid call and settled after. | `src/server/ai/gateway.ts` `reserveBudget`, `recordBlocked`, route list with `fallbackModelId` |
| Expired/revoked credentials | A non-retryable 401/403 becomes connector status `restricted` (and failures `error`) via `healthFromError`; the policy engine refuses external actions on unhealthy connectors, and Settings > Connections shows what to reconnect. | `connectors/http.ts` `healthFromError`; `src/server/policy.ts` |
| Emergency stop | Worker cancels or requeues claimed jobs (without consuming an attempt) while the stop is on. | `worker.ts` execute |
| Worker dead but web alive | `/api/health` returns 503 (stale heartbeat), the uptime monitor alerts; Docker restarts a crashed worker (`restart: unless-stopped`). | `src/app/api/health/route.ts` |

Verification procedure on the Docker host: `docker compose kill -s KILL worker` while jobs run, `docker compose up -d worker`,
watch `docker compose logs worker` for `recovered expired jobs` within one lease period; disconnect the network (or block egress)
and confirm jobs go to `queued` with later `run_at`, then recover.

## Troubleshooting

- `web` unhealthy: `docker compose logs web`. Most common: wrong `POSTGRES_PASSWORD` after the volume was created (change it with `ALTER USER`, see OPERATIONS.md) or a failed migration.
- `/api/health` 503 with `checks.worker=false`: `docker compose logs worker`; `docker compose up -d worker`.
- HTTPS not issued: DNS not pointing at the server yet, or ports 80/443 closed; `docker compose logs caddy`.
- Videos fail: check `docker compose exec worker ffmpeg -version` and free disk in `/data`.
- Permissions on `/data`: images create it owned by `node` (uid 1000); for a bind mount instead of the named volume, `chown 1000:1000` it.
