import type { AgentKind } from "@/db/schema";
import type { IntelTask } from "@/server/intel/tasks";

/**
 * The 32 logical roles of the AI Marketing Department, mapped honestly onto what the system runs.
 * A role is "active" only when code runs it today, "partial" when part of the job is implemented,
 * and "planned" when nothing runs yet. Roles share runtime agents (see AGENTS in the schema).
 */
export type RoleStatus = "active" | "partial" | "planned";
export type RoleGroup = "Leadership" | "Intelligence" | "Strategy" | "Content & channels" | "Growth" | "Sales & revenue" | "Governance" | "Learning";
export const ROLE_GROUPS: RoleGroup[] = ["Leadership", "Intelligence", "Strategy", "Content & channels", "Growth", "Sales & revenue", "Governance", "Learning"];

/** Background job kinds registered in src/server/jobs/handlers.ts and the worker. */
export const KNOWN_JOB_KINDS = [
  "orchestrator.tick",
  "cycle.start",
  "cycle.stage",
  "agent.run",
  "intel.run",
  "action.execute",
  "publish.due",
  "sales.followups",
  "performance.collect",
  "social.cadence",
  "news.shorts",
  "social.replies",
  "maintenance",
] as const;
export type KnownJobKind = (typeof KNOWN_JOB_KINDS)[number];
export const KNOWN_STAGES = ["research", "strategy", "content", "publishing"] as const;
export type KnownStage = (typeof KNOWN_STAGES)[number];

export type AgentRole = {
  id: string;
  name: string;
  group: RoleGroup;
  purpose: string;
  /** Runtime agent kinds whose agent_runs represent this role's work. */
  agents: AgentKind[];
  intelTasks: IntelTask[];
  jobKinds: KnownJobKind[];
  stages: KnownStage[];
  /** Page where the role's work is visible. */
  page: { href: string; label: string };
  status: RoleStatus;
  /** Required for partial and planned: what is missing or how it is covered. */
  note?: string;
};

const R = (r: Omit<AgentRole, "agents" | "intelTasks" | "jobKinds" | "stages"> & Partial<Pick<AgentRole, "agents" | "intelTasks" | "jobKinds" | "stages">>): AgentRole => ({
  agents: [],
  intelTasks: [],
  jobKinds: [],
  stages: [],
  ...r,
});

export const AGENT_ROLES: AgentRole[] = [
  R({
    id: "cmo", name: "AI Chief Marketing Officer", group: "Leadership",
    purpose: "Runs the whole programme: decides what to research, which opportunity to pursue and which strategy to draft.",
    agents: ["orchestrator", "opportunity", "strategy"], intelTasks: ["opportunity", "strategy"], jobKinds: ["orchestrator.tick", "cycle.start"],
    page: { href: "/opportunities", label: "Opportunities" }, status: "active",
  }),
  R({
    id: "marketing_director", name: "Marketing Director", group: "Leadership",
    purpose: "Sequences each marketing cycle (research, strategy, content, publishing) and stops it on budget, policy or stop controls.",
    agents: ["orchestrator"], jobKinds: ["orchestrator.tick", "cycle.start", "cycle.stage"], stages: ["research", "strategy", "content", "publishing"],
    page: { href: "/agents", label: "Agent runs" }, status: "active",
  }),
  R({
    id: "market_intelligence", name: "Market Intelligence Agent", group: "Intelligence",
    purpose: "Researches the market from public sources and records findings labelled fact, inference or hypothesis.",
    agents: ["market"], intelTasks: ["market"], stages: ["research"],
    page: { href: "/market", label: "Market Radar" }, status: "active",
  }),
  R({
    id: "competitor_intelligence", name: "Competitor Intelligence Agent", group: "Intelligence",
    purpose: "Finds competitors and watches their public pages for changes.",
    agents: ["competitor"], intelTasks: ["competitor_discovery", "competitor_radar"],
    page: { href: "/competitors", label: "Competitor Radar" }, status: "active",
  }),
  R({
    id: "customer_insight", name: "Customer Insight Agent", group: "Intelligence",
    purpose: "Extracts pains, questions and segments from public discussions.",
    agents: ["customer"], intelTasks: ["customer"],
    page: { href: "/market", label: "Market Radar" }, status: "active",
  }),
  R({
    id: "opportunity_discovery", name: "Opportunity Discovery Agent", group: "Intelligence",
    purpose: "Scores growth opportunities from findings with the organisation's scoring weights.",
    agents: ["opportunity"], intelTasks: ["opportunity"],
    page: { href: "/opportunities", label: "Opportunity Center" }, status: "active",
  }),
  R({
    id: "product_positioning", name: "Product Positioning Agent", group: "Strategy",
    purpose: "Drafts positioning and messaging angles for a product.",
    agents: ["strategy"], intelTasks: ["strategy"], stages: ["strategy"],
    page: { href: "/strategy", label: "Strategy Studio" }, status: "partial",
    note: "Positioning is a section of each strategy and a knowledge item; there is no standalone positioning workflow or testing.",
  }),
  R({
    id: "pricing_intelligence", name: "Pricing Intelligence Agent", group: "Intelligence",
    purpose: "Tracks competitor pricing shown on their public pages.",
    agents: ["competitor"], intelTasks: ["competitor_radar"],
    page: { href: "/competitors", label: "Competitor Radar" }, status: "partial",
    note: "Only competitor pricing quotes captured by Competitor Radar. No pricing recommendations or price changes (pricing changes always need a person).",
  }),
  R({
    id: "growth_strategy", name: "Growth Strategy Agent", group: "Strategy",
    purpose: "Turns an opportunity into a strategy with channels, content plan, KPIs and validation criteria.",
    agents: ["strategy"], intelTasks: ["strategy"], stages: ["strategy"],
    page: { href: "/strategy", label: "Strategy Studio" }, status: "active",
  }),
  R({
    id: "seo", name: "SEO Agent", group: "Growth",
    purpose: "Finds keywords from observed demand signals (questions, mentions), never invented search volumes.",
    agents: ["seo"], intelTasks: ["seo"],
    page: { href: "/growth", label: "Growth Lab" }, status: "active",
  }),
  R({
    id: "content_strategy", name: "Content Strategy Agent", group: "Strategy",
    purpose: "Plans angles, content types and the posting schedule inside each strategy.",
    agents: ["strategy"], intelTasks: ["strategy"], stages: ["strategy"],
    page: { href: "/strategy", label: "Strategy Studio" }, status: "active",
  }),
  R({
    id: "copywriting", name: "Copywriting Agent", group: "Content & channels",
    purpose: "Drafts posts and emails from the plan using only verified facts.",
    agents: ["content"], stages: ["content"],
    page: { href: "/content", label: "Content" }, status: "active",
  }),
  R({
    id: "social_media", name: "Social Media Agent", group: "Content & channels",
    purpose: "Keeps every connected social account posting several times a day (with pictures and explainer videos), at each platform's best hours, following its growth playbook; makes narrated trending-news Shorts for YouTube when switched on; tracks followers and learns what gets reach.",
    agents: ["content"], jobKinds: ["publish.due", "action.execute", "performance.collect", "social.cadence", "news.shorts"], stages: ["content", "publishing"],
    page: { href: "/audience", label: "Audience growth" }, status: "active",
  }),
  R({
    id: "community_engagement", name: "Community Engagement Agent", group: "Growth",
    purpose: "Answers comments, replies, mentions and reviews on the connected accounts every hour (holding anything sensitive for a person), and finds community questions Aura could help answer.",
    agents: ["community"], intelTasks: ["community"], jobKinds: ["social.replies"],
    page: { href: "/comments", label: "Comments" }, status: "active",
    note: "Replies only on the organization's own accounts, never in other people's communities.",
  }),
  R({
    id: "partnership_outreach", name: "Partnership and Outreach Agent", group: "Growth",
    purpose: "Researches each qualified organisation on its own website and writes it a tailored proposal email, then one short follow-up.",
    agents: ["sales", "outreach"], intelTasks: ["outreach"], jobKinds: ["sales.followups"],
    page: { href: "/acquisition", label: "Acquisition Center" }, status: "partial",
    note: "Proposals go only to public role addresses, after the outreach readiness checks and the outreach_email policy (approval below autonomy level 5). Partner discovery is not a separate workflow.",
  }),
  R({
    id: "distribution", name: "Distribution Agent", group: "Growth",
    purpose: "Finds directories and lists to submit to, prepares listing copy and publishes through connectors.",
    agents: ["distribution", "content"], intelTasks: ["directories"], jobKinds: ["publish.due"], stages: ["publishing"],
    page: { href: "/growth", label: "Growth Lab" }, status: "active",
  }),
  R({
    id: "developer_marketing", name: "Developer Marketing Agent", group: "Content & channels",
    purpose: "Reaches developers through DEV and WordPress posts and developer-community research.",
    agents: ["content", "market"], jobKinds: ["publish.due"],
    page: { href: "/settings/connections", label: "Connections" }, status: "partial",
    note: "Publishing to DEV and WordPress and GitHub/Hacker News research exist; there is no developer-specific playbook (docs, changelogs, sample code).",
  }),
  R({
    id: "video_marketing", name: "Video Marketing Agent", group: "Content & channels",
    purpose: "Scripts and produces marketing video.",
    page: { href: "/content", label: "Content" }, status: "planned",
    note: "No video generation or publishing exists.",
  }),
  R({
    id: "email_marketing", name: "Email Marketing Agent", group: "Content & channels",
    purpose: "Sends welcome and follow-up emails to consenting leads, with unsubscribe handling and daily limits.",
    agents: ["sales"], jobKinds: ["sales.followups"],
    page: { href: "/leads", label: "Leads" }, status: "partial",
    note: "One-to-one lifecycle emails only. No newsletters, segments or campaign sequences.",
  }),
  R({
    id: "sales_development", name: "Sales Development Agent", group: "Sales & revenue",
    purpose: "Follows up with leads and suggests prospects, within the email policy.",
    agents: ["sales"], jobKinds: ["sales.followups"],
    page: { href: "/pipeline", label: "Pipeline" }, status: "active",
  }),
  R({
    id: "lead_qualification", name: "Lead Qualification Agent", group: "Sales & revenue",
    purpose: "Scores each lead from rules (valid email, consent, company, message) and sets its status.",
    agents: ["sales"],
    page: { href: "/leads", label: "Leads" }, status: "active",
  }),
  R({
    id: "conversion_optimization", name: "Conversion Optimization Agent", group: "Growth",
    purpose: "Improves landing pages and funnels from measured conversion.",
    agents: ["experiment"], page: { href: "/revenue", label: "Revenue" }, status: "partial",
    note: "Measures the real funnel (clicks → landing views → sign-ups → conversions) and can test variants in Experiments. It never changes landing pages by itself.",
  }),
  R({
    id: "experiment", name: "Experiment Agent", group: "Growth",
    purpose: "Runs controlled experiments and decides from results.",
    agents: ["experiment"], intelTasks: ["experiments"], page: { href: "/experiments", label: "Experiments" }, status: "active",
    note: "Designs experiments only at autonomy level 4+, and a person starts them. Declares a winner only with p < 0.05 and enough samples per variant; otherwise inconclusive.",
  }),
  R({
    id: "analytics", name: "Analytics Agent", group: "Learning",
    purpose: "Collects post metrics hourly and compares what worked.",
    agents: ["performance"], jobKinds: ["performance.collect"],
    page: { href: "/analytics", label: "Analytics" }, status: "active",
  }),
  R({
    id: "revenue_intelligence", name: "Revenue Intelligence Agent", group: "Sales & revenue",
    purpose: "Connects marketing activity to revenue.",
    page: { href: "/revenue", label: "Revenue" }, status: "active",
    note: "Last-touch attribution of real conversions (signed API, landing sign-ups, manual entry) to channel, post and campaign via aura_ref/UTM. No estimates; strategy attribution only where a post belongs to an experiment.",
  }),
  R({
    id: "customer_feedback", name: "Customer Feedback Agent", group: "Learning",
    purpose: "Learns what people say about the product.",
    agents: ["customer"], intelTasks: ["customer"],
    page: { href: "/market", label: "Market Radar" }, status: "partial",
    note: "Reads public discussions only. No first-party feedback channel (surveys, support inbox) is connected.",
  }),
  R({
    id: "product_intelligence", name: "Product Intelligence Agent", group: "Intelligence",
    purpose: "Finds product gaps and feature requests from evidence.",
    agents: ["product_intel"], intelTasks: ["product_intel"], page: { href: "/product-intel", label: "Product Intelligence" }, status: "active",
    note: "Suggestions trace to findings with sources; they never change the product or its code — a person decides.",
  }),
  R({
    id: "compliance", name: "Compliance and Brand Safety Agent", group: "Governance",
    purpose: "Checks every post and email against the policy engine: banned phrases, claims, links, limits, mode, pause and emergency stop.",
    agents: ["compliance"], jobKinds: ["action.execute", "publish.due"],
    page: { href: "/approvals", label: "Approvals" }, status: "active",
    note: "Implemented as the policy engine (src/server/policy.ts), not an AI agent, so it has no agent runs of its own.",
  }),
  R({
    id: "quality_assurance", name: "Quality Assurance Agent", group: "Governance",
    purpose: "Blocks unbacked numbers and duplicates in drafts and routes risky items to approval.",
    agents: ["content"], stages: ["content"],
    page: { href: "/approvals", label: "Approvals" }, status: "partial",
    note: "Rule-based checks (numeric claims, similarity, length) inside the content flow. No separate AI reviewer.",
  }),
  R({
    id: "budget_governance", name: "Budget Governance Agent", group: "Governance",
    purpose: "Reserves AI budget before each paid call, enforces daily/monthly caps and the zero-budget policy.",
    page: { href: "/costs", label: "Costs" }, status: "active",
    note: "Implemented in the AI gateway (budget reservation), not as an agent with runs.",
  }),
  R({
    id: "learning_memory", name: "Learning and Memory Agent", group: "Learning",
    purpose: "Records lessons from results and keeps business knowledge with its confidence and source.",
    agents: ["performance"], jobKinds: ["performance.collect"],
    page: { href: "/knowledge", label: "Knowledge Center" }, status: "active",
  }),
  R({
    id: "executive_reporting", name: "Executive Reporting Agent", group: "Learning",
    purpose: "Summarises what happened and what needs a decision.",
    page: { href: "/", label: "Command center" }, status: "partial",
    note: "The Command center summarises live data. No written weekly report or email digest is generated.",
  }),
];

export const ROLE_BY_ID = new Map(AGENT_ROLES.map((r) => [r.id, r]));
