# Frontend (operator console)

React 19 + TypeScript + Vite. Runtime dependencies: `react-router-dom`, `@tanstack/react-query`, `lucide-react`. Tests: vitest + Testing Library + jsdom. All versions are exactly pinned.

## Commands (from `frontend/`)

- `npm run dev` - Vite dev server, proxies `/api` to `localhost:8000`.
- `npm run check` - strict type check. `npm run build` - type check and production build. `npm test` - vitest.

## Structure

| Path | Purpose |
| --- | --- |
| `src/api` | Typed `api()` client (cookie session, `X-CSRF-Token` on mutations, optional `Idempotency-Key`, `ApiError`, friendly `errorMessage`), shared types, `useSubmitKey` |
| `src/auth` | `AuthProvider` loads `/browser-session/me`, holds identity and the CSRF token in memory only; 401 anywhere resets to the sign-in screen |
| `src/tenancy` | `TenancyProvider` loads `/catalog/workspaces`; the active organization/workspace is persisted in `sessionStorage` as IDs only and validated against the server list |
| `src/theme` | light / dark / system theme (`data-theme` on `<html>`, persisted preference) |
| `src/components` | Design system: `ui.tsx` (Button, fields, Badge, Card, Skeleton, EmptyState, ErrorState, Notice), `Dialog` (focus trap), `ConfirmDialog`, `Toast` (ARIA live), `TagInput`, `ErrorBoundary` |
| `src/features/*` | One folder per module (products, settings, home, auth) with its own data hooks and pages |
| `src/routes` | `AppShell` (sidebar, top bar), `NotAvailable` |
| `src/modules.ts` | Single registry of the 18 PROJECT.md modules (icon, path, availability, planned capabilities) |
| `src/styles.css` | CSS variables (tokens), components, responsive rules |

## Conventions

- Browser code talks only to `/api/v1`. It never calls AI providers, databases or third parties, and never stores tokens in web storage.
- Every mutation goes through `api()` (CSRF added automatically). Creates pass `idempotencyKey: key.get()` from `useSubmitKey()` and call `key.reset()` on success so retries of the same submit reuse one key.
- Updates send the record `version`; a 409 `version_conflict` is shown as a friendly message and the query is refetched.
- Query keys start with the resource name then tenant/workspace IDs, so data never leaks between scopes. Auth reset clears the whole query cache.
- Modules without a backend must render `NotAvailable` (no fake data or metrics).
- Forms use labelled controls, inline errors, `aria-live` regions for async results and the `Dialog` component for modals.

## Adding a module

1. Add or update its entry in `src/modules.ts` (set `available: true` once a backend exists).
2. Create `src/features/<name>/` with `api.ts` (react-query hooks using `api()`) and page components.
3. Register the route in `src/App.tsx` inside `AuthedRoutes`. Modules left `available: false` get a `NotAvailable` route automatically.
4. Use `useScope()` for tenant/workspace IDs and `useTenancy().isAdmin` to gate admin-only UI (the server remains the authority).
5. Add a test for non-trivial logic.

## Content, publishing and knowledge (frontend assumptions)

- Features: `features/knowledge` (product Knowledge tab), `features/content` (Content Studio; pure logic in `logic.ts`), `features/publishing` (calendar, analytics, shared channel/publication hooks), `features/settings/ChannelsSettings`.
- Reviewer roles (approve, reject, schedule): owner, admin, operator. Channel management: `isAdmin`. Viewers are read-only. The server stays authoritative.
- Thread edits send `body` as the thread items joined with a blank line; confirm with the backend contract.
- Generation runs are polled via `GET /agent-runs/{id}` (2s, backing off to 10s); the new draft IDs are taken from `asset_ids`.
- Mastodon connect redirects to the provider; the return `?connected=` / `?error=` query is consumed once and removed from the URL.

## Marketing, email, analytics, billing and admin modules

- Features: `features/campaigns`, `features/research` (Market Intelligence, Competitors and SEO share `ResearchViews`), `features/leads`, `features/email` (page plus Settings, Email), `features/analytics` (hub with Websites, Tracked links, Insights and the original Social posts tab), `features/settings/BillingSettings` (billing and support access), `features/admin`, `features/announcements`.
- Shared components: `Tabs` (ARIA tabs with arrow keys), `CopyButton`/`CopyBox`, `charts` (`BarList`, `BarSeries`, `UsageBar`; no chart library, every graphic has a text alternative), `ProductGate` (active product picker kept per workspace in sessionStorage).
- The Platform Admin nav item and `/admin` route exist only when `GET /admin/system/health` succeeds; 404 `admin_disabled`, 403 and 401 hide them. Billing 404 `billing_disabled` shows a self-hosted message. Billing and support access are owner-only; email settings, forms, imports and contact export/erase are owner/admin.
- Secrets are shown once and kept only in component state: form tokens, the webhook URL and signing secret. The SMTP password is write-only (blank on save keeps the stored one).
- Untrusted text (findings, sources, content, announcements) is rendered as text; external links use `rel="noopener noreferrer"` and only http(s) URLs are linked. Billing redirects are followed only when https.
- Assumptions to verify: email responses are plain documents (`docs/EMAIL.md`) whose shapes were read from the service code; "send now" for an email campaign is `scheduled_at: null`.

## Backend assumptions to verify

Role names (`owner`, `admin`, `member`, `viewer`), data classifications, billing modes (`zero_cost`, `metered`), the GET `/emergency-stop` response shape and `DELETE ...?capability=` clearing are inferred from the contract and isolated in `features/settings` for easy adjustment.
