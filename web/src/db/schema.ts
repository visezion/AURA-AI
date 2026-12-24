import { sql } from "drizzle-orm";
import {
  bigserial,
  bigint,
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/* ------------------------------------------------------------------ */
/* Constants shared by the schema, services and UI                      */
/* ------------------------------------------------------------------ */

export const CHANNELS = ["x", "linkedin", "instagram", "facebook", "mastodon", "bluesky", "email", "blog"] as const;
export type Channel = (typeof CHANNELS)[number];

export const POST_STATUSES = [
  "draft",
  "scheduled",
  "publishing",
  "published",
  "simulated",
  "manual",
  "failed",
] as const;
export type PostStatus = (typeof POST_STATUSES)[number];

export const CAMPAIGN_STATUSES = ["planned", "active", "done"] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

/** manual: AI drafts, people act. assisted: AI prepares, people approve. autonomous: AI acts within policy.
 *  safe_test: full workflow, but nothing leaves the system. */
export const MODES = ["manual", "assisted", "autonomous", "safe_test"] as const;
export type Mode = (typeof MODES)[number];

export const ROLES = ["owner", "admin", "editor", "viewer"] as const;
export type Role = (typeof ROLES)[number];

export const AGENTS = ["orchestrator", "market", "strategy", "content", "sales", "performance"] as const;
export type AgentKind = (typeof AGENTS)[number];

export const PROVIDER_KINDS = ["openai", "anthropic", "ollama", "openai_compatible"] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export const LEAD_STATUSES = [
  "new",
  "qualified",
  "contacted",
  "replied",
  "converted",
  "unsubscribed",
  "disqualified",
] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];

export const KNOWLEDGE_KINDS = [
  "fact",
  "audience",
  "competitor",
  "trend",
  "problem",
  "opportunity",
  "positioning",
  "brand",
  "lesson",
  "source",
] as const;
export type KnowledgeKind = (typeof KNOWLEDGE_KINDS)[number];

/** verified: supported by a cited source. assumption: plausible, unconfirmed. recommendation: AI advice. */
export const KNOWLEDGE_STATUSES = ["verified", "assumption", "recommendation", "unknown"] as const;
export type KnowledgeStatus = (typeof KNOWLEDGE_STATUSES)[number];

export const CONNECTOR_KINDS = ["mastodon", "smtp", "bluesky", "linkedin", "facebook", "x", "devto", "wordpress", "manual"] as const;
export type ConnectorKind = (typeof CONNECTOR_KINDS)[number];

const ts = (name: string) => timestamp(name, { withTimezone: true });
const created = () => ts("created_at").notNull().defaultNow();

/* ------------------------------------------------------------------ */
/* Tenancy and identity                                                 */
/* ------------------------------------------------------------------ */

export const organizations = pgTable("organizations", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  mode: text("mode").$type<Mode>().notNull().default("safe_test"),
  /** Paused: agents stop starting new work; scheduled jobs wait. */
  paused: boolean("paused").notNull().default(false),
  /** Emergency stop: nothing external happens and no AI is called until an owner clears it. */
  emergencyStop: boolean("emergency_stop").notNull().default(false),
  /** AI operating budget, in micro-dollars (1 USD = 1,000,000). 0 = only free providers. */
  aiDailyBudgetMicros: bigint("ai_daily_budget_micros", { mode: "number" }).notNull().default(0),
  aiMonthlyBudgetMicros: bigint("ai_monthly_budget_micros", { mode: "number" }).notNull().default(0),
  /** Advertising budget. Paid promotion is not implemented, so this stays informational. */
  adBudgetMicros: bigint("ad_budget_micros", { mode: "number" }).notNull().default(0),
  timezone: text("timezone").notNull().default("UTC"),
  createdAt: created(),
});

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  email: text("email").notNull().unique(),
  name: text("name").notNull().default(""),
  passwordHash: text("password_hash").notNull(),
  failedLogins: integer("failed_logins").notNull().default(0),
  lockedUntil: ts("locked_until"),
  lastLoginAt: ts("last_login_at"),
  createdAt: created(),
});

export const memberships = pgTable(
  "memberships",
  {
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    role: text("role").$type<Role>().notNull().default("viewer"),
    createdAt: created(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.organizationId] })],
);

export const sessions = pgTable(
  "sessions",
  {
    /** SHA-256 of the session token; the token itself only lives in the user's cookie. */
    id: text("id").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    expiresAt: ts("expires_at").notNull(),
    userAgent: text("user_agent").notNull().default(""),
    createdAt: created(),
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

/** Fixed-window counters for rate limiting (login, sign-up, public forms). */
export const rateLimits = pgTable("rate_limits", {
  key: text("key").primaryKey(),
  windowStart: ts("window_start").notNull(),
  count: integer("count").notNull().default(0),
});

export const appSettings = pgTable("app_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/* ------------------------------------------------------------------ */
/* Products, campaigns, content, leads                                  */
/* ------------------------------------------------------------------ */

export const products = pgTable(
  "products",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    url: text("url").notNull().default(""),
    tagline: text("tagline").notNull().default(""),
    description: text("description").notNull().default(""),
    audience: text("audience").notNull().default(""),
    tone: text("tone").notNull().default("professional"),
    /** When true, the orchestrator runs marketing cycles for this product. */
    autonomous: boolean("autonomous").notNull().default(false),
    /** Days between full marketing cycles. */
    cycleDays: integer("cycle_days").notNull().default(7),
    postsPerCycle: integer("posts_per_cycle").notNull().default(5),
    createdAt: created(),
  },
  (t) => [index("products_org_idx").on(t.organizationId)],
);

export const campaigns = pgTable(
  "campaigns",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    goal: text("goal").notNull().default(""),
    channels: text("channels").array().notNull().default([]),
    startDate: date("start_date"),
    endDate: date("end_date"),
    status: text("status").$type<CampaignStatus>().notNull().default("planned"),
    cycleId: integer("cycle_id"),
    createdAt: created(),
  },
  (t) => [index("campaigns_product_idx").on(t.productId), index("campaigns_org_idx").on(t.organizationId)],
);

export const posts = pgTable(
  "posts",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    campaignId: integer("campaign_id").references(() => campaigns.id, { onDelete: "set null" }),
    channel: text("channel").$type<Channel>().notNull(),
    body: text("body").notNull(),
    status: text("status").$type<PostStatus>().notNull().default("draft"),
    source: text("source").$type<"manual" | "template" | "ai">().notNull().default("manual"),
    angle: text("angle").notNull().default(""),
    topic: text("topic").notNull().default(""),
    scheduledAt: ts("scheduled_at"),
    publishedAt: ts("published_at"),
    connectorId: integer("connector_id"),
    externalId: text("external_id"),
    externalUrl: text("external_url"),
    publishAttempts: integer("publish_attempts").notNull().default(0),
    lastError: text("last_error"),
    /** Latest engagement numbers reported by the platform (null = not collected). */
    metrics: jsonb("metrics").$type<Record<string, number> | null>(),
    metricsAt: ts("metrics_at"),
    cycleId: integer("cycle_id"),
    createdAt: created(),
  },
  (t) => [
    index("posts_product_idx").on(t.productId),
    index("posts_org_idx").on(t.organizationId),
    index("posts_status_scheduled_idx").on(t.status, t.scheduledAt),
  ],
);

export const leads = pgTable(
  "leads",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    name: text("name").notNull().default(""),
    company: text("company").notNull().default(""),
    message: text("message").notNull().default(""),
    consent: boolean("consent").notNull().default(false),
    source: text("source").notNull().default("landing"),
    status: text("status").$type<LeadStatus>().notNull().default("new"),
    score: integer("score"),
    scoreReasons: jsonb("score_reasons").$type<string[]>(),
    contactCount: integer("contact_count").notNull().default(0),
    lastContactedAt: ts("last_contacted_at"),
    nextFollowUpAt: ts("next_follow_up_at"),
    unsubscribeToken: text("unsubscribe_token")
      .notNull()
      .default(sql`md5(random()::text || clock_timestamp()::text)`),
    createdAt: created(),
  },
  (t) => [
    uniqueIndex("leads_product_email_uq").on(t.productId, t.email),
    index("leads_org_idx").on(t.organizationId),
    uniqueIndex("leads_unsubscribe_uq").on(t.unsubscribeToken),
  ],
);

/** Organisations worth approaching, suggested by research. Never holds invented contact details. */
export const prospects = pgTable(
  "prospects",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    kind: text("kind").notNull().default("customer"),
    website: text("website").notNull().default(""),
    reason: text("reason").notNull().default(""),
    sourceUrl: text("source_url").notNull().default(""),
    status: text("status").$type<"suggested" | "verified" | "rejected">().notNull().default("suggested"),
    evidenceStatus: text("evidence_status").$type<"verified" | "assumption">().notNull().default("assumption"),
    agentRunId: integer("agent_run_id"),
    createdAt: created(),
  },
  (t) => [index("prospects_org_idx").on(t.organizationId)],
);

export const emailMessages = pgTable(
  "email_messages",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    leadId: integer("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"welcome" | "follow_up">().notNull(),
    subject: text("subject").notNull(),
    body: text("body").notNull(),
    status: text("status").$type<"pending" | "sent" | "simulated" | "failed" | "skipped">().notNull().default("pending"),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    providerMessageId: text("provider_message_id"),
    error: text("error"),
    sentAt: ts("sent_at"),
    createdAt: created(),
  },
  (t) => [index("email_messages_lead_idx").on(t.leadId)],
);

/* ------------------------------------------------------------------ */
/* Objectives, cycles, agents                                            */
/* ------------------------------------------------------------------ */

export const OBJECTIVE_METRICS = ["leads", "landing_views", "link_clicks", "engagement", "posts_published"] as const;
export type ObjectiveMetric = (typeof OBJECTIVE_METRICS)[number];

export const objectives = pgTable(
  "objectives",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    metric: text("metric").$type<ObjectiveMetric>().notNull(),
    target: integer("target").notNull(),
    periodDays: integer("period_days").notNull().default(30),
    status: text("status").$type<"active" | "paused" | "done">().notNull().default("active"),
    createdAt: created(),
  },
  (t) => [index("objectives_product_idx").on(t.productId)],
);

export const CYCLE_STAGES = [
  "research",
  "strategy",
  "content",
  "publishing",
  "sales",
  "performance",
  "done",
] as const;
export type CycleStage = (typeof CYCLE_STAGES)[number];

export const cycles = pgTable(
  "cycles",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    stage: text("stage").$type<CycleStage>().notNull().default("research"),
    status: text("status").$type<"running" | "succeeded" | "failed" | "cancelled">().notNull().default("running"),
    /** Plan produced by the strategy agent (validated JSON). */
    plan: jsonb("plan"),
    summary: text("summary").notNull().default(""),
    mode: text("mode").$type<Mode>().notNull(),
    startedAt: ts("started_at").notNull().defaultNow(),
    finishedAt: ts("finished_at"),
  },
  (t) => [
    index("cycles_product_idx").on(t.productId, t.startedAt),
    // At most one running cycle per product, enforced by the database.
    uniqueIndex("cycles_one_running_uq").on(t.productId).where(sql`status = 'running'`),
  ],
);

export const agentRuns = pgTable(
  "agent_runs",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id").references(() => products.id, { onDelete: "cascade" }),
    cycleId: integer("cycle_id").references(() => cycles.id, { onDelete: "set null" }),
    jobId: bigint("job_id", { mode: "number" }),
    agent: text("agent").$type<AgentKind>().notNull(),
    task: text("task").notNull(),
    status: text("status").$type<"running" | "succeeded" | "failed" | "blocked">().notNull().default("running"),
    /** Plain-language account of what the agent did and why. */
    summary: text("summary").notNull().default(""),
    output: jsonb("output"),
    error: text("error"),
    usedAi: boolean("used_ai").notNull().default(false),
    costMicros: bigint("cost_micros", { mode: "number" }).notNull().default(0),
    startedAt: ts("started_at").notNull().defaultNow(),
    finishedAt: ts("finished_at"),
  },
  (t) => [index("agent_runs_org_idx").on(t.organizationId, t.startedAt), index("agent_runs_cycle_idx").on(t.cycleId)],
);

/** Business memory. Every item says whether it is verified, an assumption or an AI recommendation. */
export const knowledge = pgTable(
  "knowledge",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id").references(() => products.id, { onDelete: "cascade" }),
    kind: text("kind").$type<KnowledgeKind>().notNull(),
    title: text("title").notNull(),
    content: text("content").notNull().default(""),
    status: text("status").$type<KnowledgeStatus>().notNull().default("assumption"),
    sourceUrl: text("source_url").notNull().default(""),
    /** 0–100. */
    confidence: integer("confidence").notNull().default(50),
    createdBy: text("created_by").notNull().default("user"),
    agentRunId: integer("agent_run_id"),
    expiresAt: ts("expires_at"),
    createdAt: created(),
  },
  (t) => [
    index("knowledge_product_idx").on(t.productId, t.kind),
    index("knowledge_org_idx").on(t.organizationId),
    index("knowledge_search_idx").using(
      "gin",
      sql`to_tsvector('english', ${t.title} || ' ' || ${t.content})`,
    ),
  ],
);

/** An action an agent proposes; executors only run actions with an allowing policy decision. */
export const actions = pgTable(
  "actions",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id").references(() => products.id, { onDelete: "cascade" }),
    agentRunId: integer("agent_run_id"),
    type: text("type").notNull(),
    /** Short, human-readable description. */
    title: text("title").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: text("status")
      .$type<"needs_approval" | "approved" | "rejected" | "executing" | "done" | "simulated" | "failed" | "blocked" | "manual">()
      .notNull(),
    decision: text("decision").$type<"allow" | "needs_approval" | "deny" | "simulate" | "manual">().notNull(),
    reasons: jsonb("reasons").$type<string[]>().notNull().default([]),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    result: jsonb("result"),
    error: text("error"),
    decidedBy: integer("decided_by"),
    decidedAt: ts("decided_at"),
    createdAt: created(),
  },
  (t) => [index("actions_org_status_idx").on(t.organizationId, t.status)],
);

/* ------------------------------------------------------------------ */
/* AI providers, models, budgets, usage                                 */
/* ------------------------------------------------------------------ */

export const aiProviders = pgTable(
  "ai_providers",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    kind: text("kind").$type<ProviderKind>().notNull(),
    name: text("name").notNull(),
    baseUrl: text("base_url").notNull().default(""),
    /** AES-256-GCM ciphertext of the API key; never sent to the browser. */
    encryptedKey: text("encrypted_key"),
    /** free: confirmed no per-call charge (e.g. local Ollama). paid: metered by the provider. */
    billing: text("billing").$type<"paid" | "free">().notNull().default("paid"),
    enabled: boolean("enabled").notNull().default(true),
    timeoutMs: integer("timeout_ms").notNull().default(60_000),
    maxRetries: integer("max_retries").notNull().default(2),
    lastCheckAt: ts("last_check_at"),
    lastCheckOk: boolean("last_check_ok"),
    lastError: text("last_error"),
    createdAt: created(),
  },
  (t) => [index("ai_providers_org_idx").on(t.organizationId)],
);

export const aiModels = pgTable(
  "ai_models",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    providerId: integer("provider_id")
      .notNull()
      .references(() => aiProviders.id, { onDelete: "cascade" }),
    model: text("model").notNull(),
    label: text("label").notNull().default(""),
    /** Price per million tokens in micro-dollars, entered by an admin from the provider's price page. */
    inputPricePerMTokMicros: bigint("input_price_micros", { mode: "number" }).notNull().default(0),
    outputPricePerMTokMicros: bigint("output_price_micros", { mode: "number" }).notNull().default(0),
    maxOutputTokens: integer("max_output_tokens").notNull().default(2000),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: created(),
  },
  (t) => [uniqueIndex("ai_models_provider_model_uq").on(t.providerId, t.model)],
);

export const agentSettings = pgTable(
  "agent_settings",
  {
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    agent: text("agent").$type<AgentKind>().notNull(),
    primaryModelId: integer("primary_model_id").references(() => aiModels.id, { onDelete: "set null" }),
    fallbackModelId: integer("fallback_model_id").references(() => aiModels.id, { onDelete: "set null" }),
    maxTokens: integer("max_tokens").notNull().default(1500),
    enabled: boolean("enabled").notNull().default(true),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.agent] })],
);

export const aiUsage = pgTable(
  "ai_usage",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id"),
    agent: text("agent").$type<AgentKind>().notNull(),
    providerId: integer("provider_id"),
    providerKind: text("provider_kind").notNull().default(""),
    model: text("model").notNull().default(""),
    purpose: text("purpose").notNull().default(""),
    /** reserved: budget held before the call. ok/error: settled. blocked: refused by budget or policy. */
    status: text("status").$type<"reserved" | "ok" | "error" | "blocked">().notNull(),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    costMicros: bigint("cost_micros", { mode: "number" }).notNull().default(0),
    latencyMs: integer("latency_ms").notNull().default(0),
    error: text("error"),
    createdAt: created(),
  },
  (t) => [index("ai_usage_org_time_idx").on(t.organizationId, t.createdAt)],
);

/* ------------------------------------------------------------------ */
/* Durable jobs                                                         */
/* ------------------------------------------------------------------ */

export const JOB_STATUSES = ["queued", "running", "succeeded", "failed", "dead", "cancelled"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const jobs = pgTable(
  "jobs",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    status: text("status").$type<JobStatus>().notNull().default("queued"),
    priority: integer("priority").notNull().default(0),
    runAt: ts("run_at").notNull().defaultNow(),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    timeoutSeconds: integer("timeout_seconds").notNull().default(300),
    leaseUntil: ts("lease_until"),
    lockedBy: text("locked_by"),
    heartbeatAt: ts("heartbeat_at"),
    idempotencyKey: text("idempotency_key"),
    result: jsonb("result"),
    lastError: text("last_error"),
    createdAt: created(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    finishedAt: ts("finished_at"),
  },
  (t) => [
    index("jobs_claim_idx").on(t.status, t.runAt, t.priority),
    index("jobs_org_idx").on(t.organizationId, t.createdAt),
    uniqueIndex("jobs_idempotency_uq").on(t.idempotencyKey),
  ],
);

export const workerHeartbeats = pgTable("worker_heartbeats", {
  workerId: text("worker_id").primaryKey(),
  startedAt: ts("started_at").notNull().defaultNow(),
  lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
  jobsDone: integer("jobs_done").notNull().default(0),
});

/* ------------------------------------------------------------------ */
/* Connectors, analytics, audit                                         */
/* ------------------------------------------------------------------ */

export const connectors = pgTable(
  "connectors",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    kind: text("kind").$type<ConnectorKind>().notNull(),
    name: text("name").notNull(),
    /** Non-secret settings (instance URL, SMTP host, sender address…). */
    config: jsonb("config").$type<Record<string, string | number | boolean>>().notNull().default({}),
    encryptedSecret: text("encrypted_secret"),
    status: text("status")
      .$type<"operational" | "not_configured" | "restricted" | "error">()
      .notNull()
      .default("not_configured"),
    accountLabel: text("account_label").notNull().default(""),
    lastCheckAt: ts("last_check_at"),
    lastError: text("last_error"),
    createdAt: created(),
  },
  (t) => [index("connectors_org_idx").on(t.organizationId)],
);

export const trackedLinks = pgTable(
  "tracked_links",
  {
    code: text("code").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    postId: integer("post_id").references(() => posts.id, { onDelete: "set null" }),
    targetUrl: text("target_url").notNull(),
    clicks: integer("clicks").notNull().default(0),
    createdAt: created(),
  },
  (t) => [index("tracked_links_product_idx").on(t.productId)],
);

/** Cookieless, first-party daily counters. No IP addresses or identifiers are stored. */
export const dailyStats = pgTable(
  "daily_stats",
  {
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    day: date("day").notNull(),
    metric: text("metric").$type<"landing_views" | "link_clicks" | "signups">().notNull(),
    value: integer("value").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.productId, t.day, t.metric] })],
);

export const auditLog = pgTable(
  "audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    organizationId: integer("organization_id"),
    actorType: text("actor_type").$type<"user" | "agent" | "system">().notNull(),
    actorId: text("actor_id").notNull().default(""),
    action: text("action").notNull(),
    target: text("target").notNull().default(""),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: created(),
  },
  (t) => [index("audit_org_time_idx").on(t.organizationId, t.createdAt)],
);

export type Organization = typeof organizations.$inferSelect;
export type User = typeof users.$inferSelect;
export type Product = typeof products.$inferSelect;
export type Campaign = typeof campaigns.$inferSelect;
export type Post = typeof posts.$inferSelect;
export type Lead = typeof leads.$inferSelect;
export type Job = typeof jobs.$inferSelect;
export type AiProvider = typeof aiProviders.$inferSelect;
export type AiModel = typeof aiModels.$inferSelect;
export type Connector = typeof connectors.$inferSelect;
export type Knowledge = typeof knowledge.$inferSelect;
export type Action = typeof actions.$inferSelect;
export type AgentRun = typeof agentRuns.$inferSelect;
export type Cycle = typeof cycles.$inferSelect;
