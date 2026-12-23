# OpenClaw as AURA's agent engine — evaluation and plan

Status: recommendation, awaiting the owner's decision (2026-12-23). Decision record: ADR-053 in `DECISIONS.md`.

## The question

Should AURA be rebuilt on OpenClaw, so that its agents run on the owner's existing Claude and ChatGPT subscriptions instead of paid API requests?

## Short answer

No to a rebuild. Yes to the goal, by a more direct route.

OpenClaw cannot deliver the main benefit (Claude subscriptions), and it would replace parts of AURA that already work and are tested. The same subscription access is available to AURA directly through the providers' own official tools. OpenClaw can still be added later as one optional, replaceable engine behind AURA's existing AI gateway.

## Facts this rests on (checked 2026-12-23)

| Topic | What the sources say | Source quality |
| --- | --- | --- |
| Claude subscriptions in OpenClaw | Anthropic stopped letting Claude plan OAuth tokens cover third-party harnesses such as OpenClaw (enforced 4 April 2026). Users must pay per token (extra usage or an API key). | Secondary (several news and blog reports). Anthropic's terms text was not found directly. |
| Claude plan with Anthropic's own tools | Anthropic's support article: when signed in with a Claude plan, "the Claude Agent SDK and `claude -p` still draw from your subscription limits"; a June 2026 change to that was paused. Max, Ultra and Team plans also include monthly API credits (October 2026). | Primary (support.claude.com, dated 30 Oct 2026). Commercial or hosted multi-user use is not addressed. |
| ChatGPT plan in other apps | OpenAI's "Sign in with ChatGPT" lets eligible Plus and Pro users run Responses API requests on their plan in participating apps. Open-source and locally hosted apps self-serve; paid or remotely hosted apps need OpenAI's interest form (limited trial). OpenClaw is a launch partner. | Primary (developers.openai.com/siwc). Caps and limit behaviour pages not yet read. |
| Codex CLI | Official OpenAI CLI that signs in with a ChatGPT plan. | Primary (OpenAI docs, OpenClaw docs). |
| OpenClaw trust model | One Gateway is one trust boundary (one operator or a mutually trusting team). Multi-user or multi-organization hosting needs one isolated Gateway per tenant. Session keys are routing selectors, not authorization. | Primary (docs.openclaw.ai security and trust model). |

## Why not rebuild on OpenClaw

1. **It does not unlock Claude subscriptions.** That route was closed to third-party harnesses in April 2026. Only ChatGPT plans work through it, and AURA can use those directly.
2. **It is built as a personal assistant, not a multi-tenant engine.** A SaaS would need a separate OpenClaw Gateway (a Node runtime with shell, browser and file tools) for every customer, which means more cost, more operations and a larger attack surface. AURA is multi-tenant by design (organization boundary, forced row-level security, cross-tenant denial tests).
3. **AURA already has the engine the spec asks OpenClaw to provide**, and it was verified end to end today. On the live server, a MailBridge run passed four research agents, the content writer and reviewer, the marketing director strategy, approvals, email and leads. Underneath are versioned agent profiles with bounded steps and tool grants, policy-gated routing with retries, failover and a circuit breaker, fail-closed zero-cost mode, spend caps, metering, idempotency, audit and emergency stop.
4. **The spec's own rules point the same way.** It asks for no tight coupling, a replaceable engine, never sharing a Gateway across tenants, and never paying silently. Running subscription work through AURA's gateway meets all four. Running AURA's business logic inside OpenClaw does not.

## Recommended route: subscription workers behind AURA's gateway

Add a new kind of AI provider, a **subscription worker**. It is an isolated container that runs the provider's own official command-line tool, signed in once by the owner:

- **Claude:** Claude Code or the Agent SDK in headless mode (`claude -p`), drawing from the owner's Claude plan, as Anthropic's support article describes.
- **ChatGPT:** the Codex CLI signed in with ChatGPT, drawing from the owner's ChatGPT plan.

AURA's gateway treats the worker like any other provider: per-agent routing, policy gates, audit, idempotency and emergency stop all still apply. It adds:

- billing mode "subscription", shown in the console as "uses your Claude or ChatGPT plan";
- a usage meter and a per-agent cap;
- when the plan limit is reached, AURA **fails closed**: the task waits or uses the free local brain if the owner allowed it. It never switches to paid API billing without the owner's permission.

Boundaries:

- **Self-hosted, one owner per install only.** That matches both the providers' plan terms and OpenClaw's own trust model. The hosted SaaS keeps customer API keys, the bundled local brain and the MCP connection, until OpenAI approves AURA for hosted Sign in with ChatGPT.
- **AURA never sees a password or cookie.** The owner signs in through the official CLI inside the worker container; that sign-in state lives in the worker's own volume, separate from AURA's database.
- **The worker gets no Docker socket, shell access to the host or AURA database credentials.** It receives a prompt and returns text or JSON, exactly like an API.
- **Untrusted content stays untrusted.** Agent prompts keep AURA's existing prompt-injection handling, and the worker's own tools (file edits, shell, web) are switched off, so it acts as a model, not as a second agent with its own powers.

Known risks:

- Provider terms can change again; the connector must be easy to switch off.
- Plan usage limits are lower and less predictable than API rate limits.
- Commercial or hosted use needs written confirmation from each provider before it is offered to paying customers.

## Where OpenClaw can still fit

An optional **OpenClaw connector** behind the same gateway interface, for a self-hosted owner who already runs OpenClaw. AURA would send a bounded task to the owner's own Gateway over its documented WebSocket protocol, keep all business state in AURA, and treat replies as untrusted. It is not needed for the subscription goal, so it is listed as a later, optional phase.

## The rest of the pasted spec

Most of the spec is AURA's own product roadmap and does not depend on OpenClaw. It is tracked against the current state in `FEATURES.md`. Larger gaps, in rough priority:

- **Publishing proof:** a real post to an authorized Mastodon or Bluesky test account, with metrics read back. This needs the owner's account.
- **More specialist agents:** trend and opportunity discovery, brand compliance, social, SEO/GEO, email, analytics and reporting.
- **Creative studio:** graphics and video (FFmpeg and Remotion run inside AURA's workers).
- **Hosted "Sign in with ChatGPT"**, pending OpenAI approval.
- **Payments:** billing adapters exist but have not been tested live.

## Phased plan (each phase ends with tests and documentation)

| Phase | Scope | Exit test |
| --- | --- | --- |
| 1 | Claude subscription worker (`claude -p`, headless, tools disabled) plus console "Connect your Claude plan" for self-host | MailBridge research and content run on the owner's Claude plan; plan limit fails closed; cross-tenant and emergency-stop tests |
| 2 | Codex subscription worker (ChatGPT plan) | Same flow on the ChatGPT plan |
| 3 | Usage meter, per-agent caps, "allow free local brain when plan limit is hit" switch | Limit, cap and fallback tests; never-paid-without-consent test |
| 4 | Additional specialist agents and real publishing proof with an authorized test account | Published post with metrics retrieved |
| 5 (optional) | OpenClaw connector for owners who run OpenClaw | Bounded task round-trip; Gateway credentials never reach the browser |
| 6 | Hosted Sign in with ChatGPT, if OpenAI approves | OAuth flow, plan usage and caps on the hosted SaaS |

## Sources

- Anthropic, "Use the Claude Agent SDK with your Claude plan": https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan
- OpenAI, Sign in with ChatGPT quickstart: https://developers.openai.com/siwc/quickstart and open-source plan usage: https://developers.openai.com/siwc/token-sharing-open-source
- OpenClaw trust model: https://docs.openclaw.ai/gateway/security/trust-model and protocol: https://docs.openclaw.ai/gateway/protocol.md
- Reports of the April 2026 Claude subscription change for third-party harnesses: https://www.mindstudio.ai/blog/anthropic-openclaw-ban-oauth-authentication , https://shoofly.dev/blog/openclaw-claude-billing-change/
- OpenClaw OpenAI provider docs: https://docs.openclaw.ai/providers/openai
