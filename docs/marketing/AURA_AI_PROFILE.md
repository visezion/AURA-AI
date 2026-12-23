# AURA AI - Product Marketing Profile

Status: DRAFT for owner approval, 2026-12-23. Purpose: register AURA AI as the first customer product in AURA itself.

Claim rule: every capability claim cites its `FEATURES.md` row or a doc. Only rows that are Verified, or Implemented with recorded passing tests, are claimable. Rows "awaiting first CI run", "live tests in progress" or Planned are listed separately and must not appear in public copy. No customers, metrics, certifications or competitor facts are asserted.

## Identity
- Name: AURA AI (Autonomous Unified Revenue Accelerator) - `PROJECT.md`.
- One line (draft): "A self-hostable, multi-tenant AI marketing workspace where you choose the AI brain and approve what gets published."
- Long description (draft): AURA AI is a self-hostable, multi-tenant platform for organizing product knowledge and running AI agents that assist with marketing work. Each organization is isolated from the others, you decide which AI to use (a bundled local model, your own API keys, or an AI client you connect), and you approve what leaves the system. Self-hosted deployments need no payment provider and no mandatory commercial service.

## Value proposition
Marketing automation you control: your data stays in your deployment, you choose and pay for the AI you use (or run it locally at no per-token cost), and every sensitive action is permissioned and audited.

## Claimable capabilities (with evidence)
| Claim | Source (FEATURES.md row or doc) | Status basis |
|---|---|---|
| Isolates each organization's data using database row-level security, with cross-tenant denial tests | Platform: initial organization/workspace database isolation; `TENANCY.md` | Verified (CI run `51124680345`) |
| Standards-based sign-in (OpenID Connect) | Platform: OIDC identity verification | Verified |
| Role-based access with tenant authorization | Platform: baseline RBAC | Verified |
| Plans, quotas and usage metering enforced by the backend | Platform: plans, entitlements, quotas and usage metering | Verified |
| Register and manage products per workspace | Products: authenticated registration; workspace discovery and listing | Verified |
| Choose your AI brain: your own API keys, provider catalog, per-agent assignment and a spend cap | AI: AI brains | Implemented; live-tested (live suite 564 passed on 2026-12-23) |
| A free local AI model is set up automatically on self-hosted installs | AI: zero-click bundled local brain; ADR-052 | Implemented; live-tested (7 unit + 7 PostgreSQL tests) |
| Connect your own Claude Code, Codex or other MCP client using your own sign-in; AURA stores none of those credentials | Integrations: personal access tokens and AURA MCP server; `docs/MCP.md` | Implemented; server-tested (real external clients untested, so do not name specific clients as supported) |
| Self-hosted deployment on your own server with backup/restore drill, smoke and load test | Operations: self-hosted LAN deployment with drills | Server-tested (smoke 12/12, load 425.8 rps, 0% errors; one server, not a production SLA) |
| Source ingestion with SSRF guard and hybrid search over your product knowledge | Knowledge row | Implemented; live PostgreSQL pass |
| Accessible light/dark console | Console rows | Implemented; no cross-browser or accessibility audit yet, so do not claim accessibility compliance |

## Not claimable yet (do not use in public copy)
Content Agent and QA, publishing to Mastodon/Bluesky, campaigns and autonomous cycle, research agents, consented email and leads, first-party analytics, Stripe billing, platform admin: all "Implemented; live tests in progress/awaiting first CI run" in `FEATURES.md`. Re-check the rows and update this file as they become Verified. Publishing was never exercised with real accounts (`TESTING.md`). Video, graphics and the full 14-agent roster are Planned.

## Target audiences (hypotheses, to be validated in beta)
1. Solo founders and small teams marketing their own software products who want data control.
2. Privacy-conscious or self-hosting-minded organizations.
3. Developers already using Claude Code, Codex or similar agents who want a marketing toolbox over MCP.
4. Small agencies managing several products (multi-workspace support exists; agency fit is unvalidated).

## Differentiators (factual, from design; not comparative claims)
- Self-hostable with no mandatory commercial service (`PROJECT.md`, `AGENTS.md`).
- Multi-tenant isolation tested at the database layer.
- Bring-your-own AI, including a zero-cost local model; strict zero-additional-cost mode fails closed (`docs/AI_GATEWAY.md`).
- Official provider authentication only; no cookie or session-credential collection (`AGENTS.md`).
- Governance: entitlements, audit events, emergency stop.

## Brand voice
Plain, precise, evidence-first. States what is verified and what is not. No hype, no superlatives, no fake urgency, no unsupported comparisons. First person plural for the team; never claim customers or testimonials that do not exist.

## Approved channels (initial)
Mastodon and Bluesky via AURA publishing (owner connects accounts); consented email newsletter; the project website with cookieless analytics; tracked links. Manual by owner: other communities, directories. See `GROWTH_STRATEGY.md`. Paid advertising is not approved.

## Conversion goal
Primary: a qualified beta signup (organization created and activated per `BUSINESS_METRICS.md`). Secondary: confirmed newsletter subscription.

## Competitor categories (to be researched by AURA's competitor agent)
No competitor facts are recorded. Categories to research only: marketing automation platforms; AI content and social-scheduling tools; self-hosted marketing/CRM suites; agent frameworks and AI automation tools; email newsletter platforms. Each entry needs a dated source before use.

## Facts the owner must confirm
Public website URL, status page, repository license, company name, pricing (none set), beta availability date.
