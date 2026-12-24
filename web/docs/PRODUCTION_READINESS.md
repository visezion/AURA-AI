# Production readiness checklist

Status as of 2026-12-24. Legend: **implemented** = code exists · **tested** = automated tests pass · **live-verified** = observed working against real services · **unavailable** = cannot be verified here (reason given).

AURA is **not yet declared ready for commercial multi-tenant SaaS operation**: several controls below are implemented and tested but not yet verified on a real PostgreSQL / Docker host.

## Platform

| Control | Implemented | Tested | Live-verified | Notes |
|---|---|---|---|---|
| Docker production stack (db, web, worker, Caddy HTTPS, backup) | yes | static checks only | **unavailable** | Docker is not installed on this PC; needs a server (`scripts/deploy.sh`, `docs/DEPLOY.md`) |
| Health endpoint (db, migrations, worker, queue) | yes | yes | yes (dev) | 503 when a check fails |
| Metrics endpoint (Prometheus, bearer token) | yes | yes | 404 without token (dev) | |
| Daily backups + restore | yes | scripts syntax-checked | **unavailable** | restore drill needed on the server |
| Rollback by image tag | documented | — | **unavailable** | |
| Dependency scanning | yes (`pnpm audit`, Dependabot, CI) | — | `pnpm audit --prod`: no known vulnerabilities | |
| Performance baseline | script (`scripts/perf.mjs`) | — | partial | re-run against a production build |

## SaaS security

| Control | Implemented | Tested | Live-verified | Notes |
|---|---|---|---|---|
| App-level tenant isolation (every query) | yes | yes (tenancy tests) | — | |
| PostgreSQL row-level security (`aura_app`, fail closed) | yes (migration 0006, `AURA_RLS=on`) | yes on PGlite via `SET ROLE` | **unavailable** | run `scripts/verify-rls.sql` on the real PostgreSQL |
| Tenant context per request / per job | yes | unit-tested | **not yet** | needs a staging run with `AURA_RLS=on` |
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

1. Deploy on a Docker host with a public domain; confirm HTTPS, health, backups and a restore drill.
2. Run `scripts/verify-rls.sql`; browse every page with `AURA_RLS=on` and confirm nothing is empty or leaks.
3. Re-run e2e and the performance script against the production build.
4. Complete the outreach readiness gate before any outreach email.
