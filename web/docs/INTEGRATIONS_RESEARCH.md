# Integrations research (read 2026-12-24)

Only facts from pages actually read are stated. "UNVERIFIED" means not confirmed by an official page I could read. Fetched pages are untrusted data. Prices change; re-check before relying on them.

## 1. Mastodon API

Sources: https://docs.joinmastodon.org/methods/statuses/ , https://docs.joinmastodon.org/api/rate-limits/ , https://docs.joinmastodon.org/methods/accounts/ , https://docs.joinmastodon.org/api/oauth-scopes/ , https://docs.joinmastodon.org/api/oauth-tokens/

- `POST /api/v1/statuses` (user token with `write:statuses`). Params: `status` (optional if `media_ids[]` given), `media_ids[]` (blocks `poll`), `in_reply_to_id`, `visibility` (`public|unlisted|private|direct`), `sensitive` (default false), `spoiler_text`, `language` (ISO 639-1).
- Idempotency: send an `Idempotency-Key` header (any string, e.g. UUID or hash); keys are "stored for up to 1 hour" (docs). So the same key within 1 hour must return the same status instead of a duplicate. Beyond 1 hour the key is forgotten; the app must keep its own dedupe record.
- `GET /api/v1/statuses/:id`: returns `replies_count`, `reblogs_count`, `favourites_count`. No token needed for public statuses; private statuses need `read:statuses`.
- `GET /api/v1/accounts/verify_credentials`: needs a user token with `profile` (added 4.3.0) or `read:accounts`. 401 = invalid token; 403 = account disabled/unconfirmed/pending; 422 = token has no authorized user.
- Scopes: `read` and `write` are high-level (include all granular `read:*` / `write:*`); docs recommend granular scopes. Default scope if none requested is `read` (4.3). Minimal set for this app: `write:statuses`, `read:statuses` (only if reading private), `profile`.
- Tokens do not expire automatically; they end when the user deletes or the app revokes them (oauth-tokens page).
- Personal token path "Preferences > Development > New application": NOT on the official pages I read. Community guides (non-official, via web search; e.g. https://learn.adafruit.com/intro-to-mastodon-api-circuitpython/generate-your-mastodon-token) describe: Preferences > Development > New application, choose scopes, save, copy "Your access token". Mark as UNVERIFIED by official docs; menu labels may vary by version.
- Rate limits: 300 calls / 5 min per account and per IP for every endpoint; media upload 30 / 30 min; delete status 30 / 30 min; headers `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`. A "statuses per 3 hours" limit is NOT documented on the page I read: UNVERIFIED (instance operators may set their own limits; treat 429 generically and honour `X-RateLimit-Reset`).

## 2. OpenAI API

Sources: https://developers.openai.com/api/docs/guides/text , https://developers.openai.com/api/docs/pricing , https://developers.openai.com/api/docs/guides/structured-outputs , https://developers.openai.com/api/reference/resources/models/methods/list , https://developers.openai.com/api/reference/resources/responses/methods/create (platform.openai.com/docs/... 301-redirects here)

- Recommended endpoint: Responses API, `POST /v1/responses` ("If you're building any text generation app, we recommend using the Responses API over the older Chat Completions API"). Text may not be at `output[0].content[0].text`; iterate `output` items (SDKs expose `output_text`).
- Structured outputs (Responses): `text.format = {type:"json_schema", name, schema, strict:true}`. Chat Completions: `response_format: {type:"json_schema", ...}` (only gpt-4o-mini / gpt-4o-2024-08-06 and later; older models JSON mode only). Still handle `refusal`, `status:"incomplete"` and validate business rules in code. First request with a new schema has extra latency. (Page read only to char 100000 of ~156000; schema-feature limits NOT read: UNVERIFIED.)
- Usage fields: the reference page names `input_tokens`, `output_tokens`, `total_tokens`, `output_tokens_details` in `usage` but I did not read their descriptions; the exact field list is only partly VERIFIED. Chat Completions uses `prompt_tokens`/`completion_tokens` (UNVERIFIED here, from general knowledge).
- `GET /v1/models`: `{object:"list", data:[{id, object:"model", created, owned_by, shutdown_date|null}], first_id, last_id, has_more}`; paginate with `after=<last_id>` while `has_more`.
- Models and standard-tier prices per 1M tokens (input / output, up to 272K input), pricing page:

| Model ID | Input | Output |
|---|---|---|
| gpt-6.3-astra (newest flagship; used in doc examples) | $8.00 | $40.00 |
| gpt-6.2-sol | $2.00 | $10.00 |
| gpt-6.1-terra | $1.00 | $5.00 |
| gpt-6-luna (cheapest listed) | $0.10 | $0.50 |
| gpt-5.4-mini | $0.75 | $4.50 |
| gpt-5.4-nano | $0.20 | $1.25 |
| gpt-4o-mini | $0.15 | $0.60 |

Many more rows exist (gpt-6-astra $10/$50, gpt-5.5 $5/$30, gpt-4.1 $2/$8, etc.). Default suggestion: do not hard-code; read the user-configured model id and keep prices in an editable table.

## 3. Anthropic Messages API

Sources: https://platform.claude.com/docs/en/api/messages , https://platform.claude.com/docs/en/api/models-list , https://platform.claude.com/docs/en/about-claude/pricing , `claude-api` skill (model table cached 2026-11-03).

- `POST https://api.anthropic.com/v1/messages`. Headers: `x-api-key`, `anthropic-version`, `content-type: application/json`. Docs examples now show `anthropic-version: 2026-10-21` (models-list page); the messages page example uses `2023-06-01`. Per the skill, on API version `2026-10-21` sending `temperature`/`top_p`/`top_k` returns 400 on every model; do not send them. Pin the version in config and test.
- Usage (`response.usage`): `input_tokens`, `output_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens` (VERIFIED in pricing page examples), plus `server_tool_use` counters.
- `GET /v1/models`: query `limit` (1-1000, default 20), `after_id`, `before_id`, `lifecycle[]` (active/deprecated/retired); returns `data[]` with `id`, `display_name`, `created_at`, `lifecycle`, `line`, `max_input_tokens`, `max_tokens`, `capabilities` (incl. `structured_outputs`), plus `first_id`, `last_id`, `has_more`.
- Structured output: `output_config.format = {type:"json_schema", schema:{...}}` (messages page); alternative is tool use with `strict:true`. Forced `tool_choice any/tool` returns 400 on Opus 5.5 / Sonnet 5.5 (skill). Prefill is removed on current models. Check `stop_reason` (`refusal`, `max_tokens`) before parsing.
- Model IDs and prices per 1M tokens (input / output), pricing page:

| Model | ID | Input | Output |
|---|---|---|---|
| Claude Fable 5.2 | claude-fable-5-2 | $8 | $40 |
| Claude Opus 5.5 | claude-opus-5-5 | $4 | $20 |
| Claude Sonnet 5.5 | claude-sonnet-5-5 | $2 | $10 |
| Claude Haiku 5.5 (prompts <=100K) | claude-haiku-5-5 | $0.10 | $0.50 |
| Claude Haiku 5.5 (prompts >100K) | claude-haiku-5-5 | $0.50 | $2.50 |
| Claude Haiku 4.5 | claude-haiku-4-5 | $1 | $5 |

The pricing page also lists "Claude Opus 5.6" ($4/$20) and "Claude Sonnet 5.6" ($2/$10); I did NOT verify their API model IDs: UNVERIFIED (use `GET /v1/models`). Cache reads are cheaper (e.g. Sonnet 5.5 $0.10/MTok). No free tier; minimum credit purchase $5.

## 4. Ollama

Sources: https://github.com/ollama/ollama/blob/main/docs/api.md , https://docs.ollama.com/api/chat

- `POST /api/chat` (`model`, `messages[{role,content}]`). `stream` defaults to true (ndjson); set `"stream": false` for one JSON object. `format` accepts `"json"` or a JSON schema object for structured output.
- Usage fields: `prompt_eval_count` (input tokens), `eval_count` (output tokens), `total_duration` (ns). Final streamed chunk has `done: true` with these stats.
- `GET /api/tags`: `{models:[{name, model, modified_at, size, digest, details{family, parameter_size, quantization_level,...}}]}`. Default local base URL `http://localhost:11434` (from general knowledge; UNVERIFIED in pages read).
- Cost: local inference, no per-token fee; record cost as 0 (hardware/electricity not metered).

## 5. Platform publishing access (single-owner app, official API only)

| Platform | What official access needs today | Single owner posts without review? | Suggested label |
|---|---|---|---|
| X | Pay-per-usage credits bought in the Developer Console; post create $0.015/request, post with URL $0.200/request; no free posting tier on the page; only promotional credits for new paying users (https://docs.x.com/x-api/getting-started/pricing) | Yes technically, but paid per request | Operational only if user funds credits and accepts cost (conflicts with strict zero-additional-cost mode: default to manual) |
| LinkedIn | `w_member_social` posts as a member; `w_organization_social` for company pages (requires page role ADMINISTRATOR/DIRECT_SPONSORED_CONTENT_POSTER/CONTENT_ADMIN). Community Management API is a vetted product (Development tier then Standard tier, screencast needed); `r_member_social` is closed. Headers `Linkedin-Version: YYYYMM`, `X-Restli-Protocol-Version: 2.0.0` (https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api , .../community-management-overview). How `w_member_social` is obtained (which product) was NOT confirmed: UNVERIFIED | Not confirmed; page posting needs approved product | Needs platform approval; manual publishing meanwhile |
| Facebook Pages | Permissions `pages_manage_posts`, `pages_read_engagement`, `pages_manage_engagement`; user needs CREATE_CONTENT/MANAGE/MODERATE task on the Page (https://developers.facebook.com/docs/pages-api/posts). Apps in Development Mode can request any permission from users with a role on the app (admin/developer/tester) without App Review; going live to others requires App Review (https://developers.facebook.com/docs/pages-api/overview) | Yes, in Development Mode for app-role holders (owner's own Page) | Operational for owner in dev mode (label "owner-only, dev mode"); otherwise needs approval |
| Instagram | Professional (business/creator) account; `instagram_content_publish` (+`instagram_basic`) or Instagram Login variants; Page Publishing Authorization if the linked Page requires it; media must be on a public URL; JPEG only for images; 100 API posts per 24h (carousel section of the same page says 50: conflicting) (https://developers.facebook.com/docs/instagram-platform/content-publishing). App Review for the owner's own account not described on that page: UNVERIFIED (Meta dev-mode rule above likely applies, not confirmed for Instagram) | Probably in dev mode; UNVERIFIED | Needs platform approval / manual until confirmed |
| YouTube | OAuth scope `youtube.upload`; default quota 10,000 units/day, `videos.insert` costs 1 unit but is limited to 100 calls/day by default (https://developers.google.com/youtube/v3/determine_quota_cost). Doc says uploads from unverified API projects are not forced private, and public/unlisted uploads need no compliance audit (https://developers.google.com/youtube/v3/guides/uploading_a_video). Video only; community posts API not mentioned: UNVERIFIED | Yes for video uploads | Operational for video only; text posts manual |
| GitHub | REST can create issue/PR comments (`POST /repos/{owner}/{repo}/issues/{n}/comments`, bearer token, `X-GitHub-Api-Version: 2026-03-10`, secondary rate limits, 422 if flagged as spam) (https://docs.github.com/en/rest/issues/comments). Releases/discussions not read: UNVERIFIED. GitHub has no social feed to publish to | Yes with a user token | Operational for release notes / comments on own repos; not a marketing feed; manual for anything else |
| Bluesky | Pages (https://docs.bsky.app/..., redirect to https://bsky.network/docs/...) returned empty content to my fetch: all details UNVERIFIED. From general knowledge: AT Protocol, app password + `com.atproto.server.createSession`, then `com.atproto.repo.createRecord` with `app.bsky.feed.post`; no app review. Treat as unconfirmed until read | Believed yes (unverified) | Operational only after the adapter is tested against a real account; otherwise manual |

Notes for the app: every connector must default to "manual publishing" until credentials are configured and a verify call succeeds; paid-per-call platforms (X) must be blocked in zero-additional-cost mode; store tokens outside client code and logs; use idempotency keys (Mastodon) or an internal dedupe table for all others.
