# AURA operations guide

## Deployment (Ubuntu + Docker Compose)

Full guide (first install script, secrets files, image tags, upgrade and rollback, monitoring, recovery behaviour): [`DEPLOY.md`](DEPLOY.md).
Short version:

1. `cp .env.example .env`, then set `AURA_SECRET_KEY` (`openssl rand -base64 48`), `POSTGRES_PASSWORD`
   (letters and digits, `openssl rand -hex 24`), `AURA_DOMAIN` and `AURA_PUBLIC_URL` (https).
   Optional research-source variables are passed to web and worker; leave blank to disable.
2. Point DNS for `AURA_DOMAIN` at the server and open ports 80 and 443.
3. `docker compose up -d --build`
4. `docker compose logs web | grep -A2 "first-time setup"` for the one-time token (or set `AURA_SETUP_TOKEN`), then open `/setup`.
5. Check `docker compose ps` (web and worker should be `healthy`).

Services: `db` (PostgreSQL 18), `web` (Next.js standalone), `worker` (background jobs via tsx), `caddy` (HTTPS), `backup` (daily dumps). `web` and `worker` share the `/data` volume (generated assets).
Both web and worker images are built from `Dockerfile` (targets `runtime` and `worker`).

## Upgrades and migrations

```bash
./scripts/backup.sh                 # always first
git pull
docker compose up -d --build
```

Migrations (`drizzle/`) run once, when `web` starts (`DB_AUTO_MIGRATE=true`). The worker sets
`DB_AUTO_MIGRATE=false` and waits for web to be healthy. With several web replicas, set
`DB_AUTO_MIGRATE=false` on all but one. To roll back, restore the pre-upgrade backup and check out the previous version.

## Backups

- The compose `backup` service already dumps daily (database + assets) into the `backups` volume (`docker compose exec backup /scripts/backup-run.sh` for one now).
- `scripts/backup.sh`: `pg_dump` custom format through the db container to `./backups/aura-<UTC>.dump`, keeps the newest
  `BACKUP_KEEP` (14). Schedule it: `0 3 * * * cd /opt/aura/web && ./scripts/backup.sh >> backups/backup.log 2>&1`.
- Off-site copy: set `BACKUP_UPLOAD_CMD` to any command taking the file path as its argument (rclone, scp, aws s3 cp wrapper).
  No cloud credentials are stored in this project.
- `scripts/backup-pglite.sh`: development data (`.data/pglite`); stop the dev server first.
- Back up `AURA_SECRET_KEY` separately (password manager). A dump without it cannot decrypt stored secrets.

### Restore drill (do this quarterly)

1. `./scripts/backup.sh` on production, copy the dump to a scratch machine with the same compose setup and the same `.env`.
2. `docker compose up -d db`, then `./scripts/restore.sh backups/aura-<stamp>.dump` (type `RESTORE`, or pass `--yes`).
3. `docker compose up -d`, open the site, sign in, confirm products, approvals and the audit log are present and `/api/health` returns 200.
4. Record the time it took. Delete the scratch copy.

## Secrets rotation

- Database password: change `POSTGRES_PASSWORD` in `.env` and run `ALTER USER aura PASSWORD '...'` in the db container, then `docker compose up -d`.
- `AURA_SECRET_KEY` encrypts AI provider keys, connector tokens and 2FA secrets. Changing it makes every one of them
  unreadable: connectors report errors, AI keys must be re-entered in Settings, and users with 2FA must be reset by an owner.
  Rotate only after a suspected leak, then re-enter all secrets and revoke the old provider tokens at their source.
- Research tokens (`GITHUB_TOKEN`, etc.): edit `.env`, `docker compose up -d` (recreates web and worker).
- Rotating user passwords/sessions: Settings > Account; sign-out invalidates database sessions.

## Monitoring

- `GET /api/health` returns 200 when the database answers, migrations are applied, the worker heartbeat is under 2 minutes old and the queue is moving; 503 otherwise (`?live=1` checks only the database and migrations). `GET /api/metrics` (Prometheus, bearer `METRICS_TOKEN`) is described in DEPLOY.md. Point an external uptime monitor at `https://<domain>/api/health`.
- The Docker healthchecks cover web (HTTP) and worker (process). In-app: `/health`, `/agents` (runs), `/costs`, `/audit`.
- Watch disk space (`dbdata`, `backups`) and the age of the newest dump.

## Emergency stop

In the app: the control bar on Home has Pause, Stop and Emergency stop (any editor). Emergency stop blocks all external
actions and AI calls; only an owner clears it (type RESUME). From the server, if the UI is unreachable:

```bash
docker compose stop worker          # no background work at all
docker compose exec db psql -U aura -d aura -c "update organizations set emergency_stop = true"
```

(Check the column name in `src/db/schema.ts` if the statement fails.) Start the worker again after clearing the stop in the UI.

## Logs

`docker compose logs -f web worker`, `docker compose logs --since 1h worker`. Docker keeps logs in the default json-file driver;
configure rotation in `/etc/docker/daemon.json` (`max-size`, `max-file`). Application history is in the in-app audit log.

## Incident steps

1. Contain: Emergency stop in the UI (or stop the worker). Revoke exposed tokens at the provider.
2. Assess: `/audit`, `/agents`, `docker compose logs`; note times and affected products.
3. Preserve: `./scripts/backup.sh` before changing anything.
4. Fix: rotate affected secrets (above), deploy the fix, check `/api/health`.
5. Recover: clear the emergency stop as owner, watch the next cycle in Safe testing mode first.
6. Review: write down cause, impact and the change that prevents a repeat.

## End-to-end tests

`pnpm e2e` runs Playwright against its own server on port 3100 with throwaway data, using the installed Chrome
(`E2E_CHANNEL=` empty selects Playwright's Chromium, as in CI). `scripts/e2e-server.mjs` copies the app to `../.aura-e2e-run`
(removed on exit) because `next dev` locks `.next` and cannot run beside a dev server on port 3000.
