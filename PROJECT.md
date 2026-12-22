# AURA AI

## Autonomous Unified Revenue Accelerator

### 1. Project vision

We are building AURA AI as a commercial-ready, multi-tenant SaaS and self-hostable autonomous AI marketing operating system capable of promoting, marketing and growing multiple products with zero required advertising budget and minimal routine human intervention.

The platform should operate continuously, automatically researching markets, developing marketing strategies, generating content, publishing campaigns, analyzing results and improving its marketing decisions.

AURA AI should function as an independent digital marketing department powered by specialized AI agents.

### 2. Primary objectives

- Eliminate dependency on paid advertising.
- Use free and open-source technologies wherever possible.
- Support multiple products and businesses independently.
- Automate routine marketing activities from research to publication.
- Continuously optimize marketing strategies based on measurable results.
- Maintain data ownership through self-hosted infrastructure.
- Provide a professional, centralized marketing management interface.
- Minimize human intervention after initial configuration.

### 2.1 SaaS and deployment objectives

- Support cloud SaaS, customer self-hosted and private enterprise deployments from one core codebase.
- Isolate every organization's users, workspaces, products, credentials, AI memory, content, analytics, billing and audit data.
- Use the hierarchy Platform -> Organization/Tenant -> Workspace -> resources.
- Enforce isolation at authorization, PostgreSQL RLS, constraints, object storage, cache, background jobs, search and observability boundaries.
- Support modular identity, billing, object storage and AI-provider adapters without mandatory commercial dependencies for self-hosted operation.
- Provide platform administration, tenant onboarding, plan entitlements, quotas, usage metering and a separate public website.
- Keep application containers stateless where practical and allow dedicated enterprise data placement later.

Every feature must define tenant ownership, roles, entitlements, resource usage/metering, audit behavior, failure recovery, export/deletion behavior and deployment-profile availability before implementation.

### 3. Core AI agents

| Agent | Responsibility |
|---|---|
| Marketing Director | Coordinates agents and develops marketing strategies. |
| Market Research Agent | Identifies market trends, opportunities and customer needs. |
| Competitor Intelligence Agent | Monitors competitors and identifies market gaps. |
| Audience Research Agent | Identifies target customers and relevant marketing channels. |
| SEO Agent | Performs keyword research and improves organic search visibility. |
| Content Agent | Creates articles, promotional posts and marketing copy. |
| Creative Agent | Produces promotional graphics and other visual materials. |
| Video Agent | Generates tutorials, demonstrations and promotional videos. |
| Social Media Agent | Schedules, publishes and monitors social media campaigns. |
| Email Marketing Agent | Manages permission-based email campaigns. |
| Lead Management Agent | Identifies and manages legitimate sales opportunities. |
| Customer Support Agent | Answers product-related questions using verified information. |
| Analytics Agent | Measures marketing effectiveness and recommends improvements. |
| Quality Assurance Agent | Verifies accuracy, originality, brand consistency and compliance. |

### 4. Core platform functionality

#### Product management

- Register unlimited products, subject to available system resources.
- Define product features, pricing, documentation, websites and audiences.
- Maintain independent brand identities and marketing strategies.
- Import product knowledge from websites, GitHub repositories and documents.

#### Campaign management

- Automatically create marketing campaigns.
- Set campaign objectives and schedules.
- Generate platform-specific content.
- Track campaign performance.
- Automatically pause ineffective or noncompliant campaigns.

#### Content studio

- Blog articles and SEO content.
- Social media posts.
- Promotional graphics.
- Product demonstration videos.
- Email newsletters.
- Product comparisons.
- Tutorials and technical documentation.
- Multilingual marketing content.

#### Marketing distribution

- LinkedIn.
- Facebook.
- Instagram.
- YouTube.
- GitHub.
- Mastodon.
- Bluesky.
- Product websites and blogs.
- Permission-based email newsletters.
- Additional platforms through modular integrations.

Only use authorized APIs and permitted automation methods. Do not bypass account restrictions, platform protections or rate limits.

#### Analytics and reporting

- Website traffic.
- Content impressions.
- Engagement rate.
- Click-through rate.
- Product downloads.
- Qualified leads.
- Conversion rate.
- Campaign performance.
- Channel effectiveness.
- Organic search performance.
- Marketing resource utilization.

### 5. Autonomous operation

Implement the following continuous marketing cycle:

1. Analyze the registered product.
2. Research the market and target audience.
3. Identify marketing opportunities.
4. Develop a campaign strategy.
5. Generate marketing content.
6. Validate content quality and accuracy.
7. Schedule and publish approved content.
8. Collect performance metrics.
9. Evaluate campaign effectiveness.
10. Adjust the marketing strategy.
11. Repeat automatically.

The system should support scheduled, event-driven and continuous operations.

Routine activities may run autonomously within configured policies. Sensitive activities, unsupported claims, account changes and actions outside established policies must be paused or escalated.

### 6. Proposed technology stack

The following core stack is selected by ADR-004. Selection is not an implementation claim: each component remains unverified until its repository and test evidence exists.

- Backend: Python and FastAPI.
- Frontend: React and TypeScript.
- Database: PostgreSQL.
- Task management: Celery and Redis or an equivalent solution.
- AI inference: Ollama with interchangeable local language models.
- Workflow automation: Python workflows and optional n8n integration.
- Market research: SearXNG and authorized public data sources.
- Media production: FFmpeg and compatible local AI tools.
- Voice generation: Piper TTS or equivalent.
- Analytics: Matomo and custom analytics collectors.
- Monitoring: Prometheus and Grafana.
- Deployment: Docker Compose.
- Operating system: Ubuntu Linux.
- Version control: Git and GitHub.

The architecture must remain modular so individual components can be replaced without rebuilding the entire platform.

Avoid paid dependencies and hard-coded infrastructure addresses. Optional commercial integrations may be supported but must not be required.

### 6.1 Multi-provider AI brain and intelligent model routing

AURA AI must provide a modular, provider-independent AI Gateway. Provider connectors must expose a standardized capability contract while preserving provider-specific features and policy restrictions.

Required connector targets are:

- OpenAI ChatGPT plan usage through officially supported Sign in with ChatGPT integrations, when AURA AI and the user are eligible.
- Claude subscription usage through officially supported Claude Agent SDK authentication, when permitted for the deployment and account.
- OpenAI API keys.
- Anthropic API keys.
- Google Gemini API keys.
- Local Ollama models.
- Private AI servers, including AEGIS.
- Custom OpenAI-compatible API endpoints.
- Future providers through versioned connector interfaces.

The AI Gateway must provide:

1. Primary, secondary and fallback provider configuration.
2. Automatic provider switching based on explicit routing policy.
3. Per-agent model and provider assignment.
4. Capability- and complexity-aware model selection.
5. Subscription allowance, token usage and API cost monitoring where providers expose reliable data.
6. Per-provider and global spending limits, including a strict zero-additional-cost mode that fails closed.
7. Provider, model and credential health monitoring.
8. Bounded retry, circuit breaking and failure recovery.
9. Durable request queues, concurrency controls and provider rate-limit handling.
10. Encrypted credential and token storage.
11. Secure OAuth with PKCE, state validation, token renewal and revocation where officially supported.
12. Response quality, latency, reliability and cost evaluation.
13. Centralized, privacy-aware AI activity and routing logs.
14. Local inference fallback when cloud providers are unavailable or disallowed.
15. Data-classification and residency policies controlling which information may be transmitted to each provider.

Provider selection must account for required capabilities, task complexity, data sensitivity, policy, availability, context size, quality history, latency, allowance and estimated incremental cost. Routing must be deterministic and auditable for a given policy snapshot.

All integrations must use officially supported authentication mechanisms and comply with provider terms. AURA AI must never extract browser cookies, copy session credentials, bypass subscription or rate limits, or use undocumented authentication flows. Subscription identity, subscription plan usage and API billing are distinct connector capabilities and must not be conflated.

The platform must remain functional without any mandatory paid AI service. Local inference is the independent fallback. Optional cloud and subscription routes may enhance quality or capacity but may not be required for core operation.

### 7. User interface

Design a modern, professional, OS-inspired interface with the following modules:

- Command Center
- AI Agents
- Products
- Market Intelligence
- Competitor Analysis
- Marketing Campaigns
- Content Studio
- Publishing Calendar
- Social Media
- SEO Management
- Leads and Customers
- Analytics
- Automation Workflows
- Integrations
- Knowledge Base
- Activity and Audit Logs
- System Health
- Settings

The frontend should support light and dark themes, responsive layouts and accessible controls.

### 8. Security and responsible automation

Implement:

- Role-based access control.
- Secure credential storage.
- API token encryption.
- OAuth token encryption, renewal, revocation and least-scope enforcement.
- Audit logging.
- Rate limiting.
- Content verification.
- Duplicate content prevention.
- Consent-based communication.
- Emergency stop controls.
- Automated backup and recovery.
- Agent permission boundaries.
- Protection against prompt injection.
- Provider-specific data egress controls and secret redaction.
- Configurable publishing and communication policies.

The system must not generate fake testimonials, deceptive claims, artificial engagement, unsolicited bulk messages or fabricated analytics.

### 8.1 SaaS production modules

The cloud SaaS profile additionally requires:

- Central identity with registration, email verification, recovery, MFA, Google/Microsoft OIDC, enterprise SSO, session/device tracking, invitations, suspension and personal/organization management. Authentication is externalizable; AURA authorization remains independent.
- Platform and tenant RBAC, including custom tenant roles, enforced on APIs and background work.
- Versioned plans, trials, subscriptions, entitlements, quotas, usage accounting, invoices/payment references, cancellation/grace/refund workflows and modular Stripe/Paddle-style adapters. No card data is stored.
- Tenant-aware Celery/Valkey queues with priority, concurrency limits, scheduling, retries, idempotency, dead letters, cancellation, emergency stops and independently scalable worker groups.
- Local-development and S3-compatible production object storage with tenant isolation, signed operations, retention, metering, ClamAV scanning, backup and recovery.
- A separate SEO-capable public website for product, pricing, use cases, documentation, FAQ, contact, legal, status, changelog, registration and login.
- Guided onboarding from verified account through organization/workspace/product/provider/channel/policy setup and initial strategy activation.
- A restricted platform administration console for tenants, users, plans, billing, usage, services, jobs, security/support events, flags, maintenance, announcements, health and audits.
- Central in-app, transactional-email and webhook notifications, with optional push delivery.
- Prometheus, Grafana, OpenTelemetry, structured logs and tenant/platform dashboards.
- A versioned REST API, scoped API keys, signed webhooks and versioned connector/agent/workflow extension contracts.
- Data export/deletion, retention, consent/privacy controls, business continuity and tested disaster recovery without unsupported certification claims.

### 9. Development roadmap

| Phase | Development milestone | Initial status |
|---|---|---|
| 1 | SaaS architecture, repository and development environment | In progress |
| 2 | Multi-tenant database, tenant isolation and core backend | In progress |
| 3 | Identity, authentication and authorization | Not started |
| 4 | Organizations, workspaces and products | Not started |
| 5 | Plans, entitlements and usage metering | Not started |
| 6 | Multi-provider AI Gateway | Not started |
| 7 | Agent orchestration and persistent memory | Not started |
| 8 | Market intelligence and campaign management | Not started |
| 9 | Content generation and creative studio | Not started |
| 10 | Publishing integrations and automation | Not started |
| 11 | Analytics, customer management and optimization | Not started |
| 12 | Platform administration and public SaaS website | Not started |
| 13 | Billing integration and guided onboarding | Not started |
| 14 | Security, scalability and performance validation | Not started |
| 15 | Staging deployment and production readiness | Not started |
| 16 | Commercial launch and ongoing improvement | Not started |

See `ROADMAP.md` for milestone weights and acceptance criteria.

### 10. Mandatory project documentation

The following files are permanent project memory and must be continuously maintained:

| File | Purpose |
|---|---|
| `PROJECT.md` | Complete project vision, scope and requirements |
| `ROADMAP.md` | Development phases and milestones |
| `PROGRESS.md` | Current development status |
| `ARCHITECTURE.md` | Technical architecture and design decisions |
| `FEATURES.md` | Feature inventory and implementation status |
| `TASKS.md` | Pending, active and completed tasks |
| `CHANGELOG.md` | Chronological history of changes |
| `SECURITY.md` | Security architecture and known risks |
| `TESTING.md` | Test cases, results and outstanding issues |
| `DECISIONS.md` | Technical decisions and their rationale |
| `HANDOVER.md` | Instructions for the next AI or developer |
| `DEPLOYMENT.md` | Installation and deployment instructions |
| `TENANCY.md` | Tenant hierarchy, isolation controls and tests |
| `IDENTITY.md` | External authentication and application-authorization boundary |
| `BILLING.md` | Plans, entitlements, subscriptions and payment adapters |
| `INFRASTRUCTURE.md` | Deployment profiles, networking and scaling |
| `API.md` | REST, API-key, webhook and plugin contracts |
| `COMPLIANCE.md` | Privacy and regulatory capability requirements |
| `DATA_MODEL.md` | SaaS aggregates, ownership and invariants |
| `OPERATIONS.md` | Monitoring, incident and platform operations |
| `DISASTER_RECOVERY.md` | Backup, recovery and continuity requirements |
| `RELEASES.md` | Production release policy and history |

Before starting a development session, read the relevant documentation and inspect the actual codebase. Before ending a development session, update `PROGRESS.md`, `TASKS.md`, `CHANGELOG.md` and `HANDOVER.md`.

### 11. Progress tracking requirements

Every feature must have one of these statuses: Not started, Planned, In progress, Implemented, Testing, Verified, Blocked or Deferred.

Do not classify a feature as verified until successful testing has been documented. Every completed task must record its identifier, description, implementation date, files created or modified, test results, known limitations, remaining dependencies and next recommended action.

Overall completion must use documented milestone weights and verified implementation results, not subjective estimates.

### 12. AI development instructions

The active AI assistant acts as principal software architect, senior software engineer, security engineer and technical project manager for AURA AI. It must:

1. Inspect the existing repository before making changes.
2. Understand the requirements and current implementation.
3. Maintain a structured development plan.
4. Implement features incrementally.
5. Write production-quality, modular and maintainable code.
6. Test every implemented feature.
7. Identify security vulnerabilities and technical limitations.
8. Avoid breaking existing functionality.
9. Keep all project documentation current.
10. Provide accurate progress reports.
11. Never claim functionality exists unless supported by code and test evidence.
12. Continue from the latest verified state rather than rebuilding completed components.

### 13. Required end-of-session report

Every development session ends with a report covering:

- Project completion status.
- Features completed, partially implemented and remaining.
- Tests performed and their results.
- Bugs and security issues discovered.
- Files modified.
- Current blockers.
- Recommended next development task.

### 14. Final objective

Deliver AURA AI as a secure, scalable, multi-tenant SaaS and self-hostable autonomous marketing operating system that can continuously promote products, generate legitimate business opportunities and optimize organic growth without requiring paid advertising or mandatory paid AI services.

### 15. Continuity instruction

When switching assistants or environments, provide this instruction:

> Read PROJECT.md, PROGRESS.md, TASKS.md, ARCHITECTURE.md and HANDOVER.md. Inspect the current codebase, verify the actual implementation status and continue from the last completed development milestone. Update all relevant project documentation before ending the session.

