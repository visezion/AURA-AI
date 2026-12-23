// Page copy that is shared between pages and structured data. Keep claims aligned with FEATURES.md.

export type Status = "verified" | "implemented" | "planned";

export const statusLabels: Record<Status, { label: string; help: string }> = {
  verified: { label: "Verified", help: "Backed by recorded passing CI tests." },
  implemented: {
    label: "Implemented, verification in progress",
    help: "Code and unit tests exist; live integration tests are still being completed.",
  },
  planned: { label: "Planned", help: "Not built yet." },
};

export interface Feature {
  name: string;
  text: string;
  status: Status;
}
export interface FeatureGroup {
  module: string;
  blurb: string;
  items: Feature[];
}

export const featureGroups: FeatureGroup[] = [
  {
    module: "Platform and tenancy",
    blurb: "The foundation every other module depends on.",
    items: [
      { name: "Organization and workspace isolation", text: "Organizations are the tenant boundary and workspaces the operational child. PostgreSQL row-level security is forced for the application role.", status: "verified" },
      { name: "OIDC identity and roles", text: "Token verification against your identity provider, with role-based access checked on every request.", status: "verified" },
      { name: "Plans, entitlements and metering", text: "Versioned plans, quotas, atomic reservations and idempotent usage accounting.", status: "verified" },
      { name: "Onboarding, members and export", text: "Organization onboarding, invitations, workspaces and an owner-only tenant export.", status: "implemented" },
      { name: "Durable background jobs and emergency stop", text: "Outbox-backed jobs, feature flags and a per-tenant emergency stop that halts automation.", status: "implemented" },
    ],
  },
  {
    module: "Knowledge and research",
    blurb: "Agents write from your sources, not from guesswork.",
    items: [
      { name: "Knowledge ingestion", text: "Crawl URLs, read GitHub repositories, paste text or upload files. A guard blocks requests to private networks, and retrieval combines full-text and vector search.", status: "implemented" },
      { name: "Market, audience, competitor and SEO research", text: "Research agents produce findings that cite their sources. An optional self-hosted SearXNG search is supported.", status: "implemented" },
    ],
  },
  {
    module: "Content, QA and approvals",
    blurb: "Nothing goes out without passing checks.",
    items: [
      { name: "Content Agent with versions", text: "Drafts grounded in your knowledge base, with every revision kept.", status: "implemented" },
      { name: "Deterministic QA", text: "Checks for unsupported claims, banned patterns and near-duplicates before approval.", status: "implemented" },
      { name: "Approval workflow", text: "Manual, assisted and autopilot modes, so you choose how much a human reviews.", status: "implemented" },
      { name: "Graphics, audio and video workflows", text: "Beyond text and SEO content.", status: "planned" },
    ],
  },
  {
    module: "Campaigns and publishing",
    blurb: "Plan, schedule and publish through official APIs only.",
    items: [
      { name: "Campaigns and Marketing Director", text: "Objectives, plan slots and an autonomous strategy-to-schedule cycle.", status: "implemented" },
      { name: "Mastodon and Bluesky publishing", text: "OAuth (Mastodon) and app-password (Bluesky) connections, encrypted credentials, scheduled posting and metrics. No browser cookies or scraping.", status: "implemented" },
      { name: "Additional channels", text: "More integrations will follow the same policy-controlled contract.", status: "planned" },
    ],
  },
  {
    module: "Email and leads",
    blurb: "Consent first, always.",
    items: [
      { name: "Newsletters with double opt-in", text: "Confirmation links, one-click unsubscribe (RFC 8058) and an immutable suppression list.", status: "implemented" },
      { name: "Consent-gated leads", text: "A lead pipeline with consent records, contact export and erasure.", status: "implemented" },
    ],
  },
  {
    module: "Analytics",
    blurb: "Measure without tracking individuals.",
    items: [
      { name: "Cookieless first-party analytics", text: "A tiny script (aura.js), tracked links, rollups and insights, all stored in your own deployment.", status: "implemented" },
      { name: "Optimization recommendations", text: "Insights feed back into the next planning cycle.", status: "implemented" },
    ],
  },
  {
    module: "AI gateway and governance",
    blurb: "Use local models first, and stay inside your budget.",
    items: [
      { name: "Ollama, OpenAI-compatible and Anthropic connectors", text: "A routing layer with retries, a circuit breaker and failover. Ollama keeps inference local.", status: "implemented" },
      { name: "Strict zero-cost mode", text: "Fails closed whenever allowance or billing state is unknown, so nothing is spent by accident.", status: "implemented" },
      { name: "Redaction and request ledger", text: "Sensitive data classification gates and a metadata-only record of AI requests.", status: "implemented" },
    ],
  },
  {
    module: "Billing and administration",
    blurb: "For operators running AURA as a service.",
    items: [
      { name: "Stripe adapter and subscription lifecycle", text: "Trial, grace, suspension and downgrade handling. No live Stripe test has been run yet, and no card data is ever stored by AURA.", status: "implemented" },
      { name: "Platform administration", text: "CLI-granted operator roles, metadata-only tenant views, owner-approved support access and announcements.", status: "implemented" },
    ],
  },
  {
    module: "Operator console",
    blurb: "One accessible place to run it.",
    items: [
      { name: "Console with light and dark themes", text: "Products, knowledge, content studio, publishing calendar, channels, analytics and settings. An accessibility audit has not been completed.", status: "implemented" },
    ],
  },
];

export const faqs: { q: string; a: string }[] = [
  { q: "What is AURA AI?", a: "AURA AI is a multi-tenant SaaS and self-hostable marketing operating system. Specialized agents research your market, write content grounded in your own sources, run QA and approvals, publish through official APIs and measure the results." },
  { q: "Does AURA run paid advertising?", a: "No. AURA is built around organic marketing and has no ad-buying features." },
  { q: "Does it need a paid AI subscription?", a: "No. AURA can run entirely on local models through Ollama. Strict zero-cost mode refuses any request that could incur additional cost, and fails closed if allowance or billing state is unknown. Hosted providers are optional." },
  { q: "Which channels can it publish to?", a: "Mastodon and Bluesky are the first integrations. Other channels are planned and are not available yet." },
  { q: "Will it fake reviews, followers or engagement?", a: "Never. AURA does not generate fake testimonials, reviews or engagement, and its content QA flags unsupported claims." },
  { q: "How does email work?", a: "Subscriptions are consent-based with double opt-in. Every email has one-click unsubscribe, and unsubscribed addresses stay suppressed." },
  { q: "Is it production ready?", a: "Be cautious. Tenant isolation, identity, RBAC and metering are verified by recorded tests. Most other modules are implemented but their live integration tests are still in progress. See the status labels on the Product page." },
  { q: "Can I self-host it?", a: "Yes. The self-hosted edition is free and open, and runs with Docker Compose. Self-hosting does not skip tenant isolation, so one install can host several organizations safely." },
  { q: "What does the hosted service cost?", a: "Plans are listed on the Pricing page. Paid hosted pricing is configured by the operator and is only shown when published." },
  { q: "Who can see my data?", a: "Only members of your organization. Platform operators see metadata and need owner approval for support access. See the Security page." },
  { q: "Do you hold security certifications?", a: "No. We make no certification or compliance claims. The Security page describes what is implemented." },
];

export const useCases = [
  { who: "Indie developers", pains: "You ship alone and marketing falls to the bottom of the list.", how: "Point AURA at your repository and docs. It researches your audience, drafts posts grounded in what your product actually does, and schedules them for your approval.", fit: "Run it on a small server with local models and keep the cost at zero." },
  { who: "Open-source maintainers", pains: "You want release notes, announcements and community updates without burning out.", how: "Ingest your README, changelog and issues as sources. Content is checked against them and published to Mastodon or Bluesky, where open-source communities already are.", fit: "Self-host for free and keep full control of your data." },
  { who: "Small SaaS teams", pains: "A few people cover product, support and growth, with no marketing hire.", how: "Use campaigns, the Marketing Director cycle, newsletters and cookieless analytics in one place, and choose assisted mode so a person approves each post.", fit: "Workspaces separate products, and roles separate who can approve." },
  { who: "Agencies", pains: "Many clients, strict separation and an audit trail.", how: "Each client can be an organization or workspace with its own knowledge, credentials and approvals. Entitlements and metering show consumption per tenant.", fit: "Separate tenants, scoped roles and audit events for each action." },
];

export const principles = [
  { title: "No paid ads", text: "Organic research, content and community work only." },
  { title: "Grounded, never invented", text: "Content cites your sources. Unsupported claims are flagged before approval." },
  { title: "Honest by design", text: "No fake reviews, followers or engagement, and no fabricated metrics." },
  { title: "Consent-based email", text: "Double opt-in, one-click unsubscribe and permanent suppression." },
  { title: "Official APIs only", text: "No scraped sessions or browser cookies. Credentials are encrypted and never shown to agents." },
  { title: "Zero-cost by default", text: "Local models and a strict mode that fails closed when cost is uncertain." },
];

export const steps = [
  { name: "Research", text: "Agents study your market, audience, competitors and search demand, citing sources." },
  { name: "Create", text: "Drafts are written from your knowledge base and campaign plan." },
  { name: "QA and approve", text: "Automated checks run first, then a person approves in manual or assisted mode." },
  { name: "Publish", text: "Approved posts go out through official APIs on a schedule." },
  { name: "Measure", text: "Cookieless analytics and channel metrics record what happened." },
  { name: "Improve", text: "Results feed the next planning cycle." },
];
