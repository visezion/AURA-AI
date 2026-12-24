# AURA — autonomous marketing platform

AURA runs a small marketing department made of AI agents. You add a product, set an objective and a budget, choose an operating mode, and the agents research, plan, write, schedule, publish (where an official integration exists), qualify leads and measure results — continuing on the server when your browser is closed.

## What it does

- **Five agents + orchestrator**: Market Intelligence, Marketing Strategy, Content & Publishing, Sales & Business Development, Performance & Optimization. Every run records what it did, why, and what it cost.
- **Four modes**: manual (AI drafts, you act), assisted (AI prepares, you approve), autonomous (AI acts within policy), safe testing (default — full workflow, nothing leaves the system).
- **Policy engine**: deterministic checks on every external action (consent, duplicates, banned claims, unverified numbers, daily limits, connector health). Purchases, contracts, pricing and paid promotion always need a person.
- **AI providers**: OpenAI, Anthropic, Ollama or any OpenAI-compatible API; model per agent with fallback; daily/monthly budgets enforced before each paid call; usage and cost ledger.
- **Durable background jobs** in PostgreSQL: leases, heartbeats, retries with backoff, dead-letter, cancellation, crash recovery, idempotency.
- **Knowledge** per product, labelled verified / assumption / recommendation / unknown, with sources.
- **Connectors**: Mastodon (publishing + metrics) and SMTP email. Other channels are clearly marked as manual publishing.
- **Analytics**: cookieless landing-page views, tracked links, sign-ups and platform metrics — unmeasured numbers are shown as "not measured", never as zero.
- **Controls**: pause, resume, stop and emergency stop on the command center.
- **Security**: owner setup token, scrypt passwords, database sessions, roles (owner/admin/editor/viewer), lockout and rate limits, encrypted credentials (AES-256-GCM), audit log, SSRF-safe fetching, prompt-injection framing for external content.

## Run locally (Windows, macOS, Linux)

```bash
pnpm install
pnpm dev            # http://localhost:3000 — the log prints a one-time setup token
```

Data is stored in `.data/pglite` (embedded PostgreSQL). The background worker runs inside the dev server.

```bash
pnpm test           # 142 unit/integration tests
pnpm typecheck && pnpm lint && pnpm build
pnpm e2e            # Playwright end-to-end suite (own server on port 3100, installed Chrome)
```

## Deploy on Ubuntu with Docker Compose

```bash
./scripts/deploy.sh --domain aura.example.com   # generates secrets, builds, starts, waits for health, prints the setup token
# or by hand: cp .env.example .env; docker compose up -d --build; docker compose logs web | grep -A2 "first-time setup"
```

This starts PostgreSQL, the web app, a separate worker, Caddy (automatic HTTPS) and a daily backup service. Upgrades, rollback, secrets files, monitoring (`/api/health`, `/api/metrics`) and recovery behaviour: [`docs/DEPLOY.md`](docs/DEPLOY.md). Optional free local AI: `docker compose --profile local-ai up -d`, then add an Ollama provider at `http://ollama:11434`.

Configuration: every environment variable is listed in `.env.example`. Backups, restore drill, upgrades, secret rotation, monitoring and incident steps: [`docs/OPERATIONS.md`](docs/OPERATIONS.md) (`scripts/backup.sh`, `scripts/restore.sh`).

## First steps after signing in

1. **Settings › AI**: add a provider and a model (with prices for paid models), assign models to agents, set a budget.
2. **Settings › Connections**: connect Mastodon and/or SMTP.
3. **Products**: check the facts, add an objective, switch on autonomous marketing.
4. Leave the mode on **safe testing** for a first cycle, review the results, then move to assisted or autonomous.

See [`../PROGRESS.md`](../PROGRESS.md) for verified status, decisions and known limitations.
