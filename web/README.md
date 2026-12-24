# AURA marketing app

A small app for planning and tracking product marketing.

- Products, each with its own tone, audience and public landing page
- Campaigns with channels, dates and status
- AI or template post drafts for X, LinkedIn, Instagram, Facebook, email and blog
- Scheduling calendar
- Public landing pages at `/p/<slug>` with consented email sign-ups
- CSV export of leads

## Stack

- Next.js 16 (App Router): server components and server actions keep data access on the server with little client code.
- PostgreSQL via Drizzle ORM with pooled connections (`pg`). Embedded PGlite is used in development so no database setup is needed.
- The web tier is stateless, so it scales horizontally behind a load balancer.

## Run locally

```
pnpm install
pnpm dev
```

Open http://localhost:3000. With no `DATABASE_URL`, data lives in `.data/pglite`. Delete that folder to reset.

## Run with Docker Compose

```
cp .env.example .env     # set POSTGRES_PASSWORD
docker compose up --build
```

The app listens on port 3000 and exposes `/api/health`. With several `web` replicas, set `DB_AUTO_MIGRATE=false` and run migrations once.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | PostgreSQL URL. Blank uses embedded PGlite. |
| `AURA_ANTHROPIC_API_KEY` | Optional, enables AI drafts. Without it, templates are used. |
| `AURA_AI_MODEL` | Model for AI drafts (default `claude-haiku-5-5`). |
| `SEED_DEMO` | Seed demo data (`false` to disable). |
| `DB_AUTO_MIGRATE` | Run migrations on startup (default true). |
| `DB_POOL_MAX` | Pool size per instance (default 10). |
| `POSTGRES_PASSWORD` | Docker Compose only. |

## Limits

- The app does not post to social networks. Copy a draft, post it yourself, then press "I posted it".
- There is no login yet. Do not expose the admin pages publicly; only `/p/*` is meant to be public.
