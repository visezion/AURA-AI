# Market Intelligence

Status: TEMPLATE with honest baseline, 2026-12-23.

## Purpose
Keep a dated, sourced record of market, audience, competitor and SEO findings that drive positioning and content. A finding without a source is not recorded.

## Data source in AURA
- Research runs: market, audience, competitor, SEO agents (`docs/RESEARCH.md`). Results are available through the console, the API, and the MCP tools `run_research`, `get_research_run`, `list_research_findings` (`docs/MCP.md`). Each finding carries its sources.
- Optional web search through SearXNG (not configured by default).
- Owner-supplied notes (manual, labelled as such).

## Update cadence
Weekly summary during Phase 2 of `COMMERCIALIZATION_PLAN.md`; full refresh monthly. Date every entry; mark entries older than 90 days as stale.

## Entry format
Date | Type (market/audience/competitor/SEO) | Finding | Source URL or run id | Confidence (sourced / inferred) | Action taken

## Current baseline
- 0 recorded findings for AURA AI as a product. The only research run on record is a test run for MailBridge on the LAN server with a local model (`TESTING.md`: 1 market, 3 audience, 2 competitor findings, 4 SEO keywords). Those were test outputs, not validated market intelligence.
- Competitors: not researched. To be researched by AURA's competitor agent. Only category names appear in `docs/marketing/AURA_AI_PROFILE.md`.
- Keyword data: none validated.
