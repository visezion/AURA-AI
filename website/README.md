# AURA AI public website

A standalone, statically prerendered marketing site (Vite + React + TypeScript, versions pinned to match `frontend/`). It has no runtime server, no CDN dependencies and no trackers. The only optional analytics is AURA's own cookieless `aura.js`.

## How it builds

`npm run build` runs, in order:

1. `scripts/gen-content.mjs` writes `src/generated/changelog.json` (from `../CHANGELOG.md`, with a small HTML-escaping markdown converter) and `src/generated/plans.json` (from `GET {VITE_AURA_API_BASE}/api/v1/plans` if reachable, otherwise `src/generated/plans.fallback.json`, which mirrors the community plan in `backend/app/cli.py`).
2. `vite build` produces the client bundle.
3. `vite build --ssr` produces the server bundle.
4. `scripts/prerender.mjs` renders every route with `renderToString` into `dist/<route>/index.html` (plus `404.html`), injecting title, description, canonical, Open Graph/Twitter tags and JSON-LD (Organization and SoftwareApplication on `/`, FAQPage on `/faq`), then writes `sitemap.xml` and `robots.txt`.

The client hydrates the prerendered markup. Navigation uses ordinary links (full page loads), so there is no client router.

## Configuration (build-time env, see `.env.example`)

| Variable | Purpose |
|---|---|
| `VITE_SITE_URL` | Canonical origin used for canonicals, sitemap, robots |
| `VITE_CONSOLE_URL` | Console base; Log in / Get started link to `/login` and `/register` |
| `VITE_STATUS_URL`, `VITE_DOCS_URL`, `VITE_REPO_URL`, `VITE_CONTACT_EMAIL` | Optional links; sections say "not configured" when empty |
| `VITE_AURA_API_BASE` | Backend origin for plans, newsletter and `aura.js` |
| `VITE_AURA_SITE_KEY` | Enables `aura.js` (needs `VITE_AURA_API_BASE`); omitted if unset |
| `VITE_NEWSLETTER_FORM_TOKEN` | Enables the signup form (posts to `/api/v1/public/forms/{token}/subscribe` with a consent checkbox and `VITE_NEWSLETTER_CONSENT_VERSION`); hidden if unset |

Legal placeholders (`{{COMPANY_NAME}}` and others) live in `src/config.ts`. Terms, Privacy and Acceptable Use are templates that need legal review; no company details are invented.

## Commands

```
npm ci --ignore-scripts
npm run check      # generates content, then type-checks
npm run build      # outputs dist/
npm run dev        # development server (no prerender)
```

## Deploy

Build the image from the repository root (the changelog is bundled):

```
docker build -f website/Dockerfile -t aura-website --build-arg VITE_SITE_URL=https://example.com .
```

Or use the optional Compose service: `docker compose --profile website up --build website` (serves on `127.0.0.1:8080`; configure with `WEBSITE_SITE_URL`, `WEBSITE_CONSOLE_URL`, `WEBSITE_AURA_API_BASE`, `WEBSITE_AURA_SITE_KEY`, `WEBSITE_NEWSLETTER_FORM_TOKEN`). nginx serves immutable cached assets, no-cache HTML, gzip and security headers (CSP, nosniff, frame denial, referrer and permissions policies). Enable the commented HSTS header when serving over HTTPS. Any static host also works: publish `dist/`.

## Content rules

No fabricated testimonials, logos, counts or metrics. Feature status labels in `src/content.ts` must follow `FEATURES.md`.
