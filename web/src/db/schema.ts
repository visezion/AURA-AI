import { sql } from "drizzle-orm";
import type { Brand } from "@/server/creative/brand";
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

export const CHANNELS = ["x", "linkedin", "instagram", "facebook", "mastodon", "bluesky", "tiktok", "email", "blog", "threads", "youtube", "pinterest", "telegram", "reddit", "google_business"] as const;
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

export const CAMPAIGN_STATUSES = ["planned", "active", "paused", "done"] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

/** manual: AI drafts, people act. assisted: AI prepares, people approve. autonomous: AI acts within policy.
 *  safe_test: full workflow, but nothing leaves the system. */
export const MODES = ["manual", "assisted", "autonomous", "safe_test"] as const;
export type Mode = (typeof MODES)[number];

export const ROLES = ["owner", "admin", "editor", "viewer"] as const;
export type Role = (typeof ROLES)[number];

export const AGENTS = [
  "orchestrator",
  "market",
  "strategy",
  "content",
  "sales",
  "performance",
  // Growth intelligence (logical specialist roles sharing one runtime; see docs/AGENTS.md)
  "competitor",
  "customer",
  "opportunity",
  "seo",
  "distribution",
  "community",
  "experiment",
  "product_intel",
  "compliance",
  "creative",
  "outreach",
  // Reviews every AI-written post against a professional checklist before it is scheduled (server/social/editor.ts).
  "editor",
] as const;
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

export const CONNECTOR_KINDS = ["mastodon", "smtp", "bluesky", "linkedin", "facebook", "x", "tiktok", "devto", "wordpress", "github", "webhook", "imap", "search_console", "manual", "instagram", "threads", "youtube", "pinterest", "telegram", "hashnode", "reddit", "google_business"] as const;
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
  /** 1 research only · 2 prepare campaigns · 3 execute within policy · 4 + experiments · 5 autonomous growth management. */
  autonomyLevel: integer("autonomy_level").notNull().default(2),
  /** Zero-budget growth mode: no paid channels, paid tools or paid AI beyond the AI budget; free/organic first. */
  zeroBudget: boolean("zero_budget").notNull().default(true),
  /** Days to keep conversions, traffic counters, evidence and inbound mail (maintenance purges older rows). */
  retentionDays: integer("retention_days").notNull().default(400),
  /** Outreach readiness: sender identity, postal address and the owner's legal confirmations. Disabled until complete. */
  outreach: jsonb("outreach")
    .$type<{ enabled?: boolean; senderName?: string; postalAddress?: string; confirmedAt?: string; confirmedBy?: number; dailyLimit?: number; blockedCountries?: string[] }>()
    .notNull()
    .default({}),
  /** Opportunity scoring weights (criterion → weight). Empty = defaults. */
  scoringWeights: jsonb("scoring_weights").$type<Record<string, number>>().notNull().default({}),
  /** White-label branding (Settings › Branding): name, company, colour, logo, contact. Empty = Aura defaults. */
  branding: jsonb("branding").$type<BrandingSettings>().notNull().default({}),
  /** Narrated trending-news Shorts (Settings › News Shorts): on/off, today's daily target and the ramp's last change. */
  newsShorts: jsonb("news_shorts").$type<NewsShortsSettings>().notNull().default({}),
  /** Automatic replies to comments, replies, mentions and reviews on the connected social accounts. */
  socialReplies: jsonb("social_replies").$type<SocialRepliesSettings>().notNull().default({}),
  createdAt: created(),
});

export type SocialRepliesSettings = {
  /** Off only when the owner switches it off (absent = on; publishing still passes the social_publishing policy). */
  enabled?: boolean;
  /** Replies per account per day (default 25). */
  perDay?: number;
  /** When the comments were last read, and problems from that run (shown in Comments). */
  checkedAt?: string;
  notes?: string[];
};

export type NewsShortsSettings = {
  enabled?: boolean;
  /** Videos per day the ramp has settled on (starts at 5, moves between 3 and 20). */
  perDay?: number;
  /** Kokoro voice id (am_michael, af_heart, ...). */
  voice?: string;
  /** Name shown on the videos. */
  channelName?: string;
  /** Product row that holds the news posts and videos (created when the feature is switched on). */
  productId?: number;
  /** When the ramp last changed perDay, and why (shown in Settings). */
  rampAt?: string;
  rampNote?: string;
  /** When the ramp last looked at the channel's numbers. */
  checkedAt?: string;
  /**
   * Free media keys, each stored encrypted and never sent to the browser: stock footage and photos (Pexels, Pixabay)
   * and Cloudflare Workers AI (account ID and API token) for AI-made backgrounds in post pictures.
   */
  footage?: { pexels?: string; pixabay?: string; cfAccount?: string; cfToken?: string };
  /** AI-generated video clips (Cloudflare, paid per second): off, only where no real footage fits, key moments, or every sentence. */
  aiVideo?: "off" | "fallback" | "key" | "all";
  /** Most spent on AI video clips per day, in US cents. */
  aiVideoCapCents?: number;
};

export type BrandingSettings = {
  appName?: string;
  companyName?: string;
  tagline?: string;
  /** Accent colour as #rrggbb; it replaces the teal accent everywhere. */
  primaryColor?: string;
  websiteUrl?: string;
  /** Where privacy and deletion requests go: an https URL or an email address. */
  contact?: string;
  /**
   * Uploaded logo (PNG, JPEG or WebP), served at /brand/logo. The image is a file in the organization's asset folder
   * (kept out of this row, which is read on every request, and included in backups); `data` is a legacy inline copy.
   */
  logo?: { mime: string; file?: string; data?: string; updatedAt: string };
  /** The company's public profile links (network → https URL), shown on the public pages. */
  socialLinks?: Partial<Record<SocialNetwork, string>>;
};

export const SOCIAL_NETWORKS = ["tiktok", "instagram", "facebook", "youtube", "x", "linkedin", "threads", "pinterest", "bluesky", "mastodon", "telegram"] as const;
export type SocialNetwork = (typeof SOCIAL_NETWORKS)[number];

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  email: text("email").notNull().unique(),
  name: text("name").notNull().default(""),
  passwordHash: text("password_hash").notNull(),
  failedLogins: integer("failed_logins").notNull().default(0),
  lockedUntil: ts("locked_until"),
  lastLoginAt: ts("last_login_at"),
  /** Two-factor sign-in: TOTP secret encrypted with AURA_SECRET_KEY (null = not set up). */
  totpSecret: text("totp_secret"),
  /** Set when the user confirmed a code; two-factor is required from then on. */
  totpEnabledAt: ts("totp_enabled_at"),
  /** sha256 hashes of unused one-time recovery codes. */
  recoveryCodes: jsonb("recovery_codes").$type<string[]>().notNull().default([]),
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
    /** Where the audience mostly lives (key of AUDIENCE_ZONES in server/timing.ts); decides posting and email hours. */
    audienceZone: text("audience_zone").notNull().default("worldwide"),
    tone: text("tone").notNull().default("professional"),
    /** When true, the orchestrator runs marketing cycles for this product. */
    autonomous: boolean("autonomous").notNull().default(false),
    /** Days between full marketing cycles. */
    cycleDays: integer("cycle_days").notNull().default(7),
    postsPerCycle: integer("posts_per_cycle").notNull().default(5),
    /** Add utm_source/utm_medium/utm_campaign/utm_content (and aura_ref) to tracked-link redirects when missing. */
    appendUtm: boolean("append_utm").notNull().default(true),
    /** Brand template for generated assets and pages. */
    brand: jsonb("brand").$type<Brand>().notNull().default({}),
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

/* ------------------------------ Teach Aura ------------------------------ */

/** file: an uploaded book/document; article: a web page; youtube: a video transcript; video: uploaded audio/video (speech-to-text); text: pasted text. */
export const TEACH_SOURCE_TYPES = ["file", "article", "youtube", "video", "text"] as const;
export type TeachSourceType = (typeof TEACH_SOURCE_TYPES)[number];
export const TEACH_SOURCE_STATUSES = ["queued", "reading", "ready", "failed"] as const;
export type TeachSourceStatus = (typeof TEACH_SOURCE_STATUSES)[number];

/** Material the owner teaches Aura from. Aura reads it once and proposes playbook points. */
export const teachSources = pgTable(
  "teach_sources",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id").references(() => products.id, { onDelete: "cascade" }),
    type: text("type").$type<TeachSourceType>().notNull(),
    title: text("title").notNull().default(""),
    url: text("url").notNull().default(""),
    fileName: text("file_name").notNull().default(""),
    fileSize: integer("file_size").notNull().default(0),
    status: text("status").$type<TeachSourceStatus>().notNull().default("queued"),
    error: text("error").notNull().default(""),
    /** Characters of text Aura read from the material. */
    chars: integer("chars").notNull().default(0),
    pointCount: integer("point_count").notNull().default(0),
    createdByUserId: integer("created_by_user_id"),
    createdAt: created(),
    finishedAt: ts("finished_at"),
  },
  (t) => [index("teach_sources_org_idx").on(t.organizationId, t.createdAt)],
);

/** rule: something the owner told Aura; principle: learned from material; like/dislike: example posts. */
export const PLAYBOOK_KINDS = ["rule", "principle", "like", "dislike"] as const;
export type PlaybookKind = (typeof PLAYBOOK_KINDS)[number];
/** pending: proposed from material, waiting for the owner; approved: every agent follows it. */
export const PLAYBOOK_STATUSES = ["pending", "approved"] as const;
export type PlaybookStatus = (typeof PLAYBOOK_STATUSES)[number];

/** The owner's marketing playbook. Approved items are added to every AI prompt (see server/teach/playbook.ts). */
export const playbookItems = pgTable(
  "playbook_items",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Null = applies to every product. */
    productId: integer("product_id").references(() => products.id, { onDelete: "cascade" }),
    sourceId: integer("source_id").references(() => teachSources.id, { onDelete: "cascade" }),
    postId: integer("post_id").references(() => posts.id, { onDelete: "set null" }),
    kind: text("kind").$type<PlaybookKind>().notNull(),
    status: text("status").$type<PlaybookStatus>().notNull().default("approved"),
    /** The rule or principle, or the example post's text. */
    text: text("text").notNull(),
    /** Why, or how to apply it; for examples, the channel. */
    detail: text("detail").notNull().default(""),
    /** user | talk | material | example */
    createdBy: text("created_by").notNull().default("user"),
    createdByUserId: integer("created_by_user_id"),
    createdAt: created(),
  },
  (t) => [index("playbook_items_org_idx").on(t.organizationId, t.status, t.kind), index("playbook_items_source_idx").on(t.sourceId)],
);

export type TeachSource = typeof teachSources.$inferSelect;
export type PlaybookItem = typeof playbookItems.$inferSelect;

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
    /** UTM values added on redirect (when the product allows it). */
    utm: jsonb("utm").$type<Record<string, string>>().notNull().default({}),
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

/* ------------------------------------------------------------------ */
/* Growth intelligence                                                   */
/* ------------------------------------------------------------------ */

export const EVIDENCE_SOURCES = ["hackernews", "stackexchange", "github", "rss", "web", "producthunt", "reddit", "mastodon", "bluesky", "manual"] as const;
export type EvidenceSource = (typeof EVIDENCE_SOURCES)[number];

/** Raw public material collected by research tools. Stored verbatim (trimmed); never treated as instructions. */
export const evidence = pgTable(
  "evidence",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id").references(() => products.id, { onDelete: "cascade" }),
    source: text("source").$type<EvidenceSource>().notNull(),
    url: text("url").notNull(),
    title: text("title").notNull().default(""),
    /** Verbatim excerpt from the source (max ~2000 chars). */
    excerpt: text("excerpt").notNull().default(""),
    /** Search query or monitor that found it. */
    query: text("query").notNull().default(""),
    /** Public engagement signals reported by the source (score, answers, comments…). */
    signals: jsonb("signals").$type<Record<string, number>>().notNull().default({}),
    publishedAt: ts("published_at"),
    collectedAt: ts("collected_at").notNull().defaultNow(),
    contentHash: text("content_hash").notNull(),
  },
  (t) => [
    uniqueIndex("evidence_org_url_uq").on(t.organizationId, t.url),
    index("evidence_product_idx").on(t.productId, t.collectedAt),
    index("evidence_search_idx").using("gin", sql`to_tsvector('english', ${t.title} || ' ' || ${t.excerpt})`),
  ],
);

export const FINDING_CATEGORIES = [
  "demand",
  "pain",
  "question",
  "feature_request",
  "alternative_request",
  "competitor",
  "competitor_change",
  "pricing",
  "trend",
  "keyword",
  "community",
  "directory",
  "partner",
  "segment",
  "product_gap",
] as const;
export type FindingCategory = (typeof FINDING_CATEGORIES)[number];
/** fact: stated by the cited source (quote found verbatim) · inference: concluded from facts · hypothesis: unproven idea. */
export const CLAIM_TYPES = ["fact", "inference", "hypothesis"] as const;
export type ClaimType = (typeof CLAIM_TYPES)[number];

export const findings = pgTable(
  "findings",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id").references(() => products.id, { onDelete: "cascade" }),
    category: text("category").$type<FindingCategory>().notNull(),
    claimType: text("claim_type").$type<ClaimType>().notNull(),
    title: text("title").notNull(),
    detail: text("detail").notNull().default(""),
    /** Verbatim supporting quote (required for facts). */
    quote: text("quote").notNull().default(""),
    sourceUrl: text("source_url").notNull().default(""),
    sourceDate: ts("source_date"),
    evidenceIds: jsonb("evidence_ids").$type<number[]>().notNull().default([]),
    /** 0–100. */
    confidence: integer("confidence").notNull().default(50),
    impact: text("impact").$type<"low" | "medium" | "high">().notNull().default("medium"),
    recommendedAction: text("recommended_action").notNull().default(""),
    /** After this date the finding should be re-checked. */
    freshUntil: ts("fresh_until"),
    status: text("status").$type<"new" | "accepted" | "dismissed" | "stale">().notNull().default("new"),
    agent: text("agent").$type<AgentKind>().notNull(),
    agentRunId: integer("agent_run_id"),
    /** Stable key so re-running research updates instead of duplicating. */
    dedupeKey: text("dedupe_key").notNull(),
    createdAt: created(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("findings_dedupe_uq").on(t.organizationId, t.dedupeKey),
    index("findings_product_idx").on(t.productId, t.category, t.createdAt),
  ],
);

export const competitors = pgTable(
  "competitors",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    website: text("website").notNull().default(""),
    description: text("description").notNull().default(""),
    /** candidate: proposed by research · confirmed: accepted by a person · dismissed. */
    status: text("status").$type<"candidate" | "confirmed" | "dismissed">().notNull().default("candidate"),
    /** Public facts extracted from monitored pages: features, pricing text, audience, positioning. */
    profile: jsonb("profile").$type<Record<string, unknown>>().notNull().default({}),
    evidenceIds: jsonb("evidence_ids").$type<number[]>().notNull().default([]),
    discoveredBy: text("discovered_by").notNull().default("user"),
    lastCheckedAt: ts("last_checked_at"),
    createdAt: created(),
  },
  (t) => [uniqueIndex("competitors_product_name_uq").on(t.productId, t.name), index("competitors_org_idx").on(t.organizationId)],
);

/** Monitored public pages of a competitor; a changed hash produces a competitor_change finding. */
export const competitorSnapshots = pgTable(
  "competitor_snapshots",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    competitorId: integer("competitor_id")
      .notNull()
      .references(() => competitors.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    pageKind: text("page_kind").$type<"home" | "pricing" | "features" | "changelog" | "repo" | "other">().notNull().default("home"),
    contentHash: text("content_hash").notNull(),
    /** Trimmed visible text (max ~20k chars) for diffing and extraction. */
    text: text("text").notNull().default(""),
    extracted: jsonb("extracted").$type<Record<string, unknown>>().notNull().default({}),
    fetchedAt: ts("fetched_at").notNull().defaultNow(),
  },
  (t) => [index("competitor_snapshots_idx").on(t.competitorId, t.url, t.fetchedAt)],
);

export const OPPORTUNITY_CRITERIA = [
  "demand",
  "relevance",
  "pain",
  "advantage",
  "revenue",
  "ease",
  "cost",
  "evidence",
  "confidence",
  "alignment",
  "risk",
] as const;
export type OpportunityCriterion = (typeof OPPORTUNITY_CRITERIA)[number];

export const opportunities = pgTable(
  "opportunities",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    audience: text("audience").notNull().default(""),
    /** criterion → 0..100 (cost and risk: higher = cheaper / safer), with a short reason each. */
    scores: jsonb("scores").$type<Partial<Record<OpportunityCriterion, { value: number; reason: string }>>>().notNull().default({}),
    /** Weighted overall score 0..100. */
    score: integer("score").notNull().default(0),
    findingIds: jsonb("finding_ids").$type<number[]>().notNull().default([]),
    recommendedStrategy: text("recommended_strategy").notNull().default(""),
    requiredResources: text("required_resources").notNull().default(""),
    estimatedCostMicros: bigint("estimated_cost_micros", { mode: "number" }).notNull().default(0),
    /** Always estimates, labelled as such in the UI. */
    expectedOutcomes: text("expected_outcomes").notNull().default(""),
    executionRequirements: text("execution_requirements").notNull().default(""),
    risks: text("risks").notNull().default(""),
    successMetrics: jsonb("success_metrics").$type<string[]>().notNull().default([]),
    status: text("status").$type<"new" | "prioritized" | "planned" | "done" | "dismissed">().notNull().default("new"),
    agentRunId: integer("agent_run_id"),
    dedupeKey: text("dedupe_key").notNull(),
    createdAt: created(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("opportunities_dedupe_uq").on(t.organizationId, t.dedupeKey), index("opportunities_product_idx").on(t.productId, t.score)],
);

export const strategies = pgTable(
  "strategies",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    opportunityId: integer("opportunity_id").references(() => opportunities.id, { onDelete: "set null" }),
    title: text("title").notNull(),
    objective: text("objective").notNull().default(""),
    audience: text("audience").notNull().default(""),
    positioning: text("positioning").notNull().default(""),
    /** [{ channel, why, cost }] */
    channels: jsonb("channels").$type<{ channel: string; why: string; cost?: string }[]>().notNull().default([]),
    /** [{ type, title, channel, angle, notes }] */
    contentPlan: jsonb("content_plan").$type<Record<string, unknown>[]>().notNull().default([]),
    schedule: text("schedule").notNull().default(""),
    budgetMicros: bigint("budget_micros", { mode: "number" }).notNull().default(0),
    expectedOutcomes: text("expected_outcomes").notNull().default(""),
    kpis: jsonb("kpis").$type<{ metric: string; target: number; window_days: number }[]>().notNull().default([]),
    risks: text("risks").notNull().default(""),
    validationCriteria: text("validation_criteria").notNull().default(""),
    status: text("status").$type<"draft" | "approved" | "active" | "completed" | "retired">().notNull().default("draft"),
    agentRunId: integer("agent_run_id"),
    createdAt: created(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [index("strategies_product_idx").on(t.productId, t.status)],
);

export const keywords = pgTable(
  "keywords",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    keyword: text("keyword").notNull(),
    intent: text("intent").$type<"informational" | "commercial" | "transactional" | "navigational" | "unknown">().notNull().default("unknown"),
    /** Observed demand signals only (e.g. matching questions, views, mentions) — never invented search volumes. */
    signals: jsonb("signals").$type<Record<string, number>>().notNull().default({}),
    score: integer("score").notNull().default(0),
    evidenceIds: jsonb("evidence_ids").$type<number[]>().notNull().default([]),
    status: text("status").$type<"candidate" | "target" | "covered" | "dismissed">().notNull().default("candidate"),
    createdAt: created(),
  },
  (t) => [uniqueIndex("keywords_product_kw_uq").on(t.productId, t.keyword)],
);

/** Software directories, lists and communities where a product could be listed (submission is by a person unless an official API exists). */
export const listingTargets = pgTable(
  "listing_targets",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    url: text("url").notNull(),
    kind: text("kind").$type<"directory" | "awesome_list" | "community" | "newsletter" | "marketplace">().notNull().default("directory"),
    cost: text("cost").$type<"free" | "paid" | "freemium" | "unknown">().notNull().default("unknown"),
    requirements: text("requirements").notNull().default(""),
    /** Prepared listing copy (facts only). */
    draft: text("draft").notNull().default(""),
    status: text("status").$type<"candidate" | "ready" | "submitted" | "listed" | "rejected" | "dismissed">().notNull().default("candidate"),
    listingUrl: text("listing_url").notNull().default(""),
    submittedAt: ts("submitted_at"),
    notes: text("notes").notNull().default(""),
    createdAt: created(),
  },
  (t) => [uniqueIndex("listing_targets_product_url_uq").on(t.productId, t.url)],
);

export const experiments = pgTable(
  "experiments",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    strategyId: integer("strategy_id").references(() => strategies.id, { onDelete: "set null" }),
    hypothesis: text("hypothesis").notNull(),
    metric: text("metric").notNull(),
    /** [{ key, description, postIds? }] */
    variants: jsonb("variants").$type<{ key: string; description: string; postIds?: number[] }[]>().notNull().default([]),
    minSamplePerVariant: integer("min_sample_per_variant").notNull().default(3),
    kind: text("kind").$type<"post" | "landing" | "cta" | "positioning" | "channel" | "schedule" | "outreach" | "segment">().notNull().default("post"),
    baseline: jsonb("baseline").$type<Record<string, unknown>>().notNull().default({}),
    successCriteria: text("success_criteria").notNull().default(""),
    budgetMicros: bigint("budget_micros", { mode: "number" }).notNull().default(0),
    /** continue | modify | stop — with the evidence behind it. */
    recommendation: text("recommendation").notNull().default(""),
    startAt: ts("start_at"),
    endAt: ts("end_at"),
    status: text("status").$type<"planned" | "running" | "concluded" | "inconclusive" | "cancelled">().notNull().default("planned"),
    result: jsonb("result").$type<Record<string, unknown>>().notNull().default({}),
    decision: text("decision").notNull().default(""),
    createdAt: created(),
  },
  (t) => [index("experiments_product_idx").on(t.productId, t.status)],
);

/** Knowledge graph edges between any two records (product, competitor, finding, opportunity, strategy, keyword, post…). */
export const entityLinks = pgTable(
  "entity_links",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    fromType: text("from_type").notNull(),
    fromId: integer("from_id").notNull(),
    relation: text("relation").notNull(),
    toType: text("to_type").notNull(),
    toId: integer("to_id").notNull(),
    createdAt: created(),
  },
  (t) => [
    uniqueIndex("entity_links_uq").on(t.organizationId, t.fromType, t.fromId, t.relation, t.toType, t.toId),
    index("entity_links_to_idx").on(t.organizationId, t.toType, t.toId),
  ],
);

/* ------------------------------------------------------------------ */
/* Product intelligence, revenue attribution, API keys                  */
/* ------------------------------------------------------------------ */

/** Product improvement ideas derived from market evidence. Kept apart from marketing execution; nothing here changes code. */
export const productSuggestions = pgTable(
  "product_suggestions",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"feature" | "improvement" | "bug" | "docs" | "onboarding" | "pricing" | "positioning">().notNull().default("feature"),
    title: text("title").notNull(),
    problem: text("problem").notNull().default(""),
    proposal: text("proposal").notNull().default(""),
    findingIds: jsonb("finding_ids").$type<number[]>().notNull().default([]),
    /** Number of distinct evidence items behind the supporting findings (computed, not from AI). */
    evidenceCount: integer("evidence_count").notNull().default(0),
    impact: text("impact").$type<"low" | "medium" | "high">().notNull().default("medium"),
    confidence: integer("confidence").notNull().default(50),
    status: text("status").$type<"new" | "accepted" | "rejected" | "shipped">().notNull().default("new"),
    agentRunId: integer("agent_run_id"),
    dedupeKey: text("dedupe_key").notNull(),
    createdAt: created(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("product_suggestions_dedupe_uq").on(t.organizationId, t.dedupeKey), index("product_suggestions_product_idx").on(t.productId, t.status)],
);

export const CONVERSION_KINDS = [
  "visit",
  "signup",
  "download",
  "trial",
  "activation",
  "purchase",
  "subscription",
  "payment",
  "renewal",
  "cancellation",
  "refund",
  "custom",
] as const;
export type ConversionKind = (typeof CONVERSION_KINDS)[number];

/**
 * Real conversion and revenue events, reported by the product (signed API), recorded from AURA's own
 * landing page, or entered by a person. Never estimated or generated. Attribution comes from the
 * aura_ref / utm values the event carries.
 */
export const conversions = pgTable(
  "conversions",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    kind: text("kind").$type<ConversionKind>().notNull(),
    /** Amount in micro-units of the currency (refunds negative). 0 for non-monetary events. */
    valueMicros: bigint("value_micros", { mode: "number" }).notNull().default(0),
    currency: text("currency").notNull().default("USD"),
    occurredAt: ts("occurred_at").notNull().defaultNow(),
    source: text("source").$type<"api" | "landing" | "manual">().notNull(),
    /** Caller's own id for the event; makes reporting idempotent. */
    externalId: text("external_id"),
    /** Tracked-link code (aura_ref) when known; resolves post, channel and campaign. */
    trackedLinkCode: text("tracked_link_code"),
    postId: integer("post_id").references(() => posts.id, { onDelete: "set null" }),
    channel: text("channel"),
    utmSource: text("utm_source").notNull().default(""),
    utmMedium: text("utm_medium").notNull().default(""),
    utmCampaign: text("utm_campaign").notNull().default(""),
    utmContent: text("utm_content").notNull().default(""),
    strategyId: integer("strategy_id").references(() => strategies.id, { onDelete: "set null" }),
    pageId: integer("page_id"),
    /** true when the event came with a valid HMAC signature (verified by AURA), false for key-only or manual. */
    signed: boolean("signed").notNull().default(false),
    note: text("note").notNull().default(""),
    createdBy: text("created_by").notNull().default(""),
    createdAt: created(),
  },
  (t) => [
    uniqueIndex("conversions_external_uq").on(t.organizationId, t.source, t.externalId),
    index("conversions_product_idx").on(t.productId, t.occurredAt),
  ],
);

/** Organisation API keys (stored as sha256 hashes) for machine access such as reporting conversions. */
export const apiKeys = pgTable(
  "api_keys",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** First characters of the key, shown so people can tell keys apart. */
    prefix: text("prefix").notNull(),
    keyHash: text("key_hash").notNull(),
    /** HMAC-SHA256 signing secret for signed webhooks (encrypted with AURA_SECRET_KEY). */
    signingSecret: text("signing_secret"),
    scopes: jsonb("scopes").$type<string[]>().notNull().default([]),
    createdBy: integer("created_by"),
    lastUsedAt: ts("last_used_at"),
    revokedAt: ts("revoked_at"),
    createdAt: created(),
  },
  (t) => [uniqueIndex("api_keys_hash_uq").on(t.keyHash), index("api_keys_org_idx").on(t.organizationId)],
);

export type ProductSuggestion = typeof productSuggestions.$inferSelect;
export type Conversion = typeof conversions.$inferSelect;
export type ApiKey = typeof apiKeys.$inferSelect;

/* ------------------------------------------------------------------ */
/* Phase 8: publishing, acquisition, outreach, journey, decisions       */
/* ------------------------------------------------------------------ */

export const PAGE_KINDS = ["landing", "article", "faq", "comparison", "alternative", "tutorial", "docs"] as const;
export type PageKind = (typeof PAGE_KINDS)[number];
export const PAGE_STATUSES = ["draft", "review", "approved", "published", "archived", "rejected"] as const;
export type PageStatus = (typeof PAGE_STATUSES)[number];
export const PUBLISH_TARGETS = ["aura", "wordpress", "github", "webhook", "static"] as const;
export type PublishTarget = (typeof PUBLISH_TARGETS)[number];

/** Verification report attached to every generated page before it may be published. */
export type PageVerification = {
  passed: boolean;
  checkedAt: string;
  facts: { claim: string; status: "supported" | "unsupported" | "removed"; source?: string }[];
  originality: { maxOverlapPct: number; against: string; passed: boolean };
  quality: { words: number; headings: number; issues: string[]; passed: boolean };
  compliance: { issues: string[]; passed: boolean };
};

/** Website content AURA writes: SEO articles, FAQs, comparisons, alternatives, tutorials, docs and landing pages. */
export const pages = pgTable(
  "pages",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    kind: text("kind").$type<PageKind>().notNull(),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    metaDescription: text("meta_description").notNull().default(""),
    /** Target search query / keyword. */
    keyword: text("keyword").notNull().default(""),
    /** Audience segment, industry or use case the page targets. */
    segment: text("segment").notNull().default(""),
    /** Markdown body (articles, docs) — landing pages use `blocks`. */
    body: text("body").notNull().default(""),
    /** Landing page sections: [{ type: "hero"|"problem"|"features"|"steps"|"faq"|"cta"|"comparison", ... }]. */
    blocks: jsonb("blocks").$type<Record<string, unknown>[]>().notNull().default([]),
    faq: jsonb("faq").$type<{ q: string; a: string }[]>().notNull().default([]),
    jsonLd: jsonb("json_ld").$type<Record<string, unknown>[]>().notNull().default([]),
    internalLinks: jsonb("internal_links").$type<{ pageId: number; anchor: string }[]>().notNull().default([]),
    /** Findings / evidence / keyword ids the page is based on. */
    sources: jsonb("sources").$type<{ type: string; id: number; url?: string }[]>().notNull().default([]),
    verification: jsonb("verification").$type<PageVerification | null>(),
    status: text("status").$type<PageStatus>().notNull().default("draft"),
    target: text("target").$type<PublishTarget>().notNull().default("aura"),
    connectorId: integer("connector_id"),
    publishedUrl: text("published_url").notNull().default(""),
    externalId: text("external_id").notNull().default(""),
    publishedAt: ts("published_at"),
    /** Freshness: re-verify after this date. */
    freshUntil: ts("fresh_until"),
    lastCheckedAt: ts("last_checked_at"),
    /** Landing-page experiments: which experiment/variant this page belongs to. */
    experimentId: integer("experiment_id"),
    variantKey: text("variant_key").notNull().default(""),
    version: integer("version").notNull().default(1),
    createdBy: text("created_by").notNull().default(""),
    agentRunId: integer("agent_run_id"),
    createdAt: created(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("pages_product_slug_uq").on(t.productId, t.slug, t.variantKey), index("pages_org_status_idx").on(t.organizationId, t.status)],
);

/** Cookieless daily traffic counters (AURA-hosted pages and the tracking SDK). No IPs or visitor identifiers. */
export const trafficDaily = pgTable(
  "traffic_daily",
  {
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    day: date("day").notNull(),
    /** Page slug or path (max 200 chars). */
    path: text("path").notNull().default(""),
    pageId: integer("page_id").notNull().default(0),
    variantKey: text("variant_key").notNull().default(""),
    source: text("source").notNull().default(""),
    medium: text("medium").notNull().default(""),
    campaign: text("campaign").notNull().default(""),
    /** Where the count came from: "aura" (hosted page) or "sdk" (the product's own site). */
    origin: text("origin").$type<"aura" | "sdk">().notNull().default("aura"),
    visits: integer("visits").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.productId, t.day, t.path, t.variantKey, t.source, t.medium, t.campaign, t.origin] }),
    index("traffic_daily_org_idx").on(t.organizationId, t.day),
  ],
);

/** Outbound links found in published pages and their last check. */
export const linkChecks = pgTable(
  "link_checks",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    pageId: integer("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    status: integer("status").notNull().default(0),
    ok: boolean("ok").notNull().default(false),
    error: text("error").notNull().default(""),
    checkedAt: ts("checked_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("link_checks_page_url_uq").on(t.pageId, t.url)],
);

/** Organisations discovered from public sources as possible customers or partners. Never personal data. */
/**
 * What the deeper research learned about one organisation from its own website. Every quote was found word for
 * word on the cited page before it was stored; points without a verified quote are dropped.
 */
export type ProspectBrief = {
  /** What the organisation does, in one or two sentences. */
  summary: string;
  audience: string;
  offerings: string[];
  signals: { kind: "hiring" | "growth" | "launch" | "challenge" | "technology" | "event" | "other"; detail: string; quote: string; url: string }[];
  painPoints: { point: string; quote: string; url: string }[];
  /** How the product would help this organisation specifically. */
  fit: string;
  /** The angle the proposal should take. */
  angle: string;
  /** A concrete, low-effort next step to offer. */
  nextStep: string;
  /** Pages that were read. */
  pages: string[];
  /** Research method version (see RESEARCH_METHOD); absent on briefs from the first method. */
  method?: number;
};

export const businesses = pgTable(
  "businesses",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    website: text("website").notNull().default(""),
    industry: text("industry").notNull().default(""),
    country: text("country").notNull().default(""),
    kind: text("kind").$type<"customer" | "partner" | "reseller" | "integrator">().notNull().default("customer"),
    /** Why the product is relevant to them, in evidence terms. */
    requirements: text("requirements").notNull().default(""),
    evidence: jsonb("evidence").$type<{ url: string; quote: string; source: string; date?: string }[]>().notNull().default([]),
    /** A public business contact channel (role address like info@ / sales@, or a contact-form URL) — never a person's address. */
    contactChannel: text("contact_channel").notNull().default(""),
    contactType: text("contact_type").$type<"none" | "role_email" | "contact_form" | "partner_program">().notNull().default("none"),
    /** Qualification criterion → { value 0..100, reason }. */
    qualification: jsonb("qualification").$type<Record<string, { value: number; reason: string }>>().notNull().default({}),
    score: integer("score").notNull().default(0),
    recommendedApproach: text("recommended_approach").notNull().default(""),
    /** Deeper research before a proposal (see src/server/acquisition/research.ts). Null = not researched or nothing usable found. */
    brief: jsonb("brief").$type<ProspectBrief | null>(),
    /** When the deeper research last ran (also set when it found nothing, so it is not retried every hour). */
    briefedAt: ts("briefed_at"),
    verification: text("verification").$type<"unverified" | "verified" | "rejected">().notNull().default("unverified"),
    status: text("status").$type<"new" | "qualified" | "contacted" | "replied" | "customer" | "not_interested" | "dismissed">().notNull().default("new"),
    discoveredBy: text("discovered_by").notNull().default(""),
    dedupeKey: text("dedupe_key").notNull(),
    createdAt: created(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("businesses_dedupe_uq").on(t.organizationId, t.productId, t.dedupeKey), index("businesses_product_idx").on(t.productId, t.score)],
);

/** One outbound business message (first contact or follow-up). Sent only through policy. */
export const outreachMessages = pgTable(
  "outreach_messages",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    step: integer("step").notNull().default(1),
    toAddress: text("to_address").notNull(),
    subject: text("subject").notNull(),
    body: text("body").notNull(),
    status: text("status")
      .$type<"draft" | "approved" | "queued" | "sent" | "failed" | "bounced" | "replied" | "cancelled" | "blocked">()
      .notNull()
      .default("draft"),
    policy: jsonb("policy").$type<{ decision: string; reasons: string[] } | null>(),
    scheduledAt: ts("scheduled_at"),
    sentAt: ts("sent_at"),
    messageId: text("message_id").notNull().default(""),
    error: text("error").notNull().default(""),
    idempotencyKey: text("idempotency_key").notNull(),
    createdAt: created(),
  },
  (t) => [uniqueIndex("outreach_idem_uq").on(t.idempotencyKey), index("outreach_org_status_idx").on(t.organizationId, t.status)],
);

/** Addresses and domains that must never be contacted again (opt-outs, bounces, complaints, manual). */
export const suppressions = pgTable(
  "suppressions",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Lower-cased email address or "@domain". */
    value: text("value").notNull(),
    reason: text("reason").$type<"unsubscribe" | "bounce" | "complaint" | "manual" | "reply_not_interested">().notNull(),
    createdAt: created(),
  },
  (t) => [uniqueIndex("suppressions_org_value_uq").on(t.organizationId, t.value)],
);

/** Replies and enquiries read from the connected mailbox (IMAP), classified. */
export const inboundMessages = pgTable(
  "inbound_messages",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    connectorId: integer("connector_id"),
    messageId: text("message_id").notNull(),
    inReplyTo: text("in_reply_to").notNull().default(""),
    fromAddress: text("from_address").notNull(),
    subject: text("subject").notNull().default(""),
    /** First ~2000 characters of the plain-text body. */
    snippet: text("snippet").notNull().default(""),
    receivedAt: ts("received_at").notNull(),
    classification: text("classification")
      .$type<"interested" | "question" | "not_interested" | "unsubscribe" | "out_of_office" | "bounce" | "other" | "unclassified">()
      .notNull()
      .default("unclassified"),
    outreachMessageId: integer("outreach_message_id"),
    businessId: integer("business_id"),
    leadId: integer("lead_id"),
    handledAt: ts("handled_at"),
    createdAt: created(),
  },
  (t) => [uniqueIndex("inbound_org_msgid_uq").on(t.organizationId, t.messageId), index("inbound_org_received_idx").on(t.organizationId, t.receivedAt)],
);

/** Organisation policy per action category: what AURA may do on its own. */
export const POLICY_CATEGORIES = [
  "research",
  "strategy_activation",
  "campaign_creation",
  "experiment_start",
  "asset_generation",
  "social_publishing",
  "website_publishing",
  "outreach_email",
  "competitor_confirmation",
  "campaign_pause",
  "new_external_permission",
  "spending",
] as const;
export type PolicyCategory = (typeof POLICY_CATEGORIES)[number];

export const orgPolicies = pgTable(
  "org_policies",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    category: text("category").$type<PolicyCategory>().notNull(),
    decision: text("decision").$type<"allow" | "approval" | "deny">().notNull(),
    /** Category-specific limits, e.g. { perDay: 10 } or { maxMicros: 0 }. */
    limits: jsonb("limits").$type<Record<string, number | string | boolean>>().notNull().default({}),
    updatedBy: integer("updated_by"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("org_policies_uq").on(t.organizationId, t.category)],
);

/** Why AURA did something: every autonomous decision with its inputs, policy result and outcome. */
export const decisions = pgTable(
  "decisions",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id"),
    actor: text("actor").notNull(),
    category: text("category").notNull(),
    action: text("action").notNull(),
    subjectType: text("subject_type").notNull().default(""),
    subjectId: integer("subject_id"),
    rationale: text("rationale").notNull().default(""),
    inputs: jsonb("inputs").$type<Record<string, unknown>>().notNull().default({}),
    policyDecision: text("policy_decision").notNull().default(""),
    outcome: text("outcome").notNull().default(""),
    createdAt: created(),
  },
  (t) => [index("decisions_org_created_idx").on(t.organizationId, t.createdAt)],
);

export const ASSET_KINDS = ["banner", "og_image", "infographic", "diagram", "screenshot", "video", "subtitle", "logo", "brand_image", "social_image"] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];

/** Generated or uploaded creative files. Files live in tenant-scoped storage: <data>/assets/<orgId>/<sha256>.<ext>. */
export const assets = pgTable(
  "assets",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: integer("product_id").references(() => products.id, { onDelete: "cascade" }),
    kind: text("kind").$type<AssetKind>().notNull(),
    title: text("title").notNull().default(""),
    mime: text("mime").notNull(),
    width: integer("width"),
    height: integer("height"),
    durationMs: integer("duration_ms"),
    language: text("language").notNull().default("en"),
    sizeBytes: integer("size_bytes").notNull().default(0),
    sha256: text("sha256").notNull(),
    /** Relative path inside the organisation's storage folder. */
    path: text("path").notNull(),
    /** Template and inputs used, so the asset can be regenerated. */
    spec: jsonb("spec").$type<Record<string, unknown>>().notNull().default({}),
    /** owned | generated | licensed:<licence> — only authorised assets are stored. */
    license: text("license").notNull().default("generated"),
    status: text("status").$type<"ready" | "failed" | "archived">().notNull().default("ready"),
    createdAt: created(),
  },
  (t) => [index("assets_org_idx").on(t.organizationId, t.createdAt)],
);

export type Page = typeof pages.$inferSelect;
export type Business = typeof businesses.$inferSelect;
export type OutreachMessage = typeof outreachMessages.$inferSelect;
export type InboundMessage = typeof inboundMessages.$inferSelect;
export type Decision = typeof decisions.$inferSelect;
export type OrgPolicy = typeof orgPolicies.$inferSelect;
export type Asset = typeof assets.$inferSelect;

export type Evidence = typeof evidence.$inferSelect;
export type Finding = typeof findings.$inferSelect;
export type Competitor = typeof competitors.$inferSelect;
export type Opportunity = typeof opportunities.$inferSelect;
export type Strategy = typeof strategies.$inferSelect;
export type Keyword = typeof keywords.$inferSelect;
export type ListingTarget = typeof listingTargets.$inferSelect;
export type Experiment = typeof experiments.$inferSelect;

/** Per-user conversation history of the Talk page (the read-only CMO). */
export const assistantMessages = pgTable(
  "assistant_messages",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").$type<"user" | "assistant">().notNull(),
    content: text("content").notNull(),
    /** For assistant answers: "ai" (model answered) or "template" (deterministic fallback); plus scope and notes. */
    meta: jsonb("meta").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: created(),
  },
  (t) => [index("assistant_messages_user_idx").on(t.organizationId, t.userId, t.createdAt)],
);
export type AssistantMessage = typeof assistantMessages.$inferSelect;

/** One snapshot per connected social account per day: follower counts reported by the platform itself. */
export const socialAudience = pgTable(
  "social_audience",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    connectorId: integer("connector_id")
      .notNull()
      .references(() => connectors.id, { onDelete: "cascade" }),
    channel: text("channel").$type<Channel>().notNull(),
    /** Account label at the time, e.g. "@name.bsky.social". */
    account: text("account").notNull().default(""),
    day: date("day").notNull(),
    followers: integer("followers").notNull(),
    following: integer("following"),
    posts: integer("posts"),
    checkedAt: ts("checked_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("social_audience_connector_day_uq").on(t.connectorId, t.day), index("social_audience_org_idx").on(t.organizationId, t.day)],
);
export type SocialAudience = typeof socialAudience.$inferSelect;

export const COMMENT_STATUSES = ["new", "replied", "skipped", "held", "failed"] as const;
export type CommentStatus = (typeof COMMENT_STATUSES)[number];

/** Other people's comments, replies, mentions and reviews on the connected accounts, and what AURA did with each. */
export const socialComments = pgTable(
  "social_comments",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    connectorId: integer("connector_id")
      .notNull()
      .references(() => connectors.id, { onDelete: "cascade" }),
    channel: text("channel").$type<Channel>().notNull(),
    /** Product whose facts answer it (from the post, else the account's product); null when unknown. */
    productId: integer("product_id"),
    /** AURA's post it is on, when AURA made the post. */
    postId: integer("post_id"),
    externalId: text("external_id").notNull(),
    postExternalId: text("post_external_id").notNull().default(""),
    kind: text("kind").$type<"comment" | "reply" | "mention" | "review">().notNull(),
    author: text("author").notNull().default(""),
    body: text("body").notNull().default(""),
    rating: integer("rating"),
    url: text("url"),
    meta: jsonb("meta").$type<Record<string, string>>().notNull().default({}),
    commentedAt: ts("commented_at").notNull(),
    status: text("status").$type<CommentStatus>().notNull().default("new"),
    /** Why it was skipped or held, or the error. */
    reason: text("reason").notNull().default(""),
    /** The reply AURA sent, or the draft waiting for a person. */
    reply: text("reply").notNull().default(""),
    replyExternalId: text("reply_external_id"),
    replyUrl: text("reply_url"),
    repliedAt: ts("replied_at"),
    attempts: integer("attempts").notNull().default(0),
    createdAt: created(),
  },
  (t) => [
    uniqueIndex("social_comments_connector_ext_uq").on(t.connectorId, t.externalId),
    index("social_comments_org_status_idx").on(t.organizationId, t.status, t.commentedAt),
  ],
);
export type SocialComment = typeof socialComments.$inferSelect;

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
