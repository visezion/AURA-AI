# Production readiness checklist

Status as of 2026-12-24. Legend: **implemented** = code exists · **tested** = automated tests pass · **live-verified** = observed working against real services · **unavailable** = cannot be verified here (reason given).

AURA is **not yet declared ready for commercial multi-tenant SaaS operation**: the stack now runs on a real Docker/PostgreSQL host (an internal Ubuntu 24.04 server on a private network address, ports 8080/8443, `AURA_RLS=on`), but a public domain, a restore drill and the outreach gate are still outstanding.

## Platform

| Control | Implemented | Tested | Live-verified | Notes |
|---|---|---|---|---|
| Docker production stack (db, web, worker, Caddy HTTPS, backup) | yes | static checks only | yes (internal server, 2026-12-24) | Installed with `install.sh`/`deploy.sh` beside another web server on 80/443. Fixed during the run: migrations-schema grant (0007), HTTPS by IP (`default_sni`), port-preserving redirect, setup-token race with the worker, duplicated tenant store across Next.js bundles |
| Health endpoint (db, migrations, worker, queue) | yes | yes | yes (server) | 503 when a check fails |
| Metrics endpoint (Prometheus, bearer token) | yes | yes | 404 without token (dev) | |
| Daily backups + restore | yes | scripts syntax-checked | backup container running; **restore not yet drilled** | |
| Rollback by image tag | documented | — | **unavailable** | |
| Dependency scanning | yes (`pnpm audit`, Dependabot, CI) | — | `pnpm audit --prod`: no known vulnerabilities | |
| Performance baseline | script (`scripts/perf.mjs`) | — | partial | re-run against a production build |

## SaaS security

| Control | Implemented | Tested | Live-verified | Notes |
|---|---|---|---|---|
| App-level tenant isolation (every query) | yes | yes (tenancy tests) | — | |
| PostgreSQL row-level security (`aura_app`, fail closed) | yes (migration 0006, `AURA_RLS=on`) | yes on PGlite via `SET ROLE` | partial (server) | policies checked by hand in psql as `aura_app`; `scripts/verify-rls.sql` not yet run there |
| Tenant context per request / per job | yes | unit-tested | yes (server, one tenant) | owner setup, sign-in and all 35 app pages load with `AURA_RLS=on`, no console errors; a second tenant not yet tried |
| Cross-tenant attack tests | yes | yes | — | |
| RBAC (owner/admin/editor/viewer) | yes | yes | yes (dev) | |
| Two-factor sign-in (TOTP) | yes | yes | yes (dev) | |
| Session rotation, idle timeout, session revoke | yes | yes | not in a browser | |
| Credentials encrypted, never sent to agents/logs/client | yes | yes | — | `AURA_SECRET_KEY` / `_FILE` |
| Prompt-injection wrapping of external text | yes | yes | — | |
| Emergency stop cancels queued + running jobs | yes | yes | yes (e2e) | in-flight single request can finish |

## Growth features

| Feature | Implemented | Tested | Live-verified |
|---|---|---|---|
| SEO content engine with verification gate | yes | yes | yes (5 pages, 2 published locally) |
| AURA-hosted pages, sitemap, robots | yes | yes | locally (no public address) |
| WordPress / GitHub / webhook / static publishing | yes | mocked | not connected |
| Search Console | yes | mocked | not connected |
| Business discovery + qualification | yes | yes | yes (Wikidata) |
| Compliant outreach + inbox | yes | yes | **off** (readiness gate not completed) |
| Events API, signed webhooks, SDKs | yes | yes | no real customer server yet |
| Customer journey / CAC | yes | yes | renders with real (sparse) data |
| Experiments v2 | yes | yes | no running experiment |
| Creative Studio (images, infographics, FFmpeg video) | yes | yes | yes (local) |
| Level-5 autonomy | yes | yes | org at level 3 (owner decision) |
| TikTok (official Content Posting API) | yes | mocked | needs a TikTok developer app + public https callback |
| Mastodon | yes | yes | **live** (real posts) |

## Before declaring production-ready

1. Deploy with a public domain (trusted certificate); run a restore drill. (HTTPS and health confirmed on the internal server.)
2. Run `scripts/verify-rls.sql` on the server and repeat the page check with a second organization. (Single-tenant page check done.)
3. Re-run e2e and the performance script against the production build.
4. Complete the outreach readiness gate before any outreach email.
