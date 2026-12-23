import { BarChart3, BookOpen, Bot, Boxes, CalendarDays, Gauge, HeartPulse, Mail, Megaphone, PenTool, Plug, Radar, ScrollText, Search, Settings, Share2, Swords, Users, Workflow, type LucideIcon } from "lucide-react";

export type ModuleDef = {
  key: string;
  label: string;
  path: string;
  icon: LucideIcon;
  /** true when a backend exists and a real page is implemented */
  available: boolean;
  summary: string;
  plans: string[];
};

const m = (key: string, label: string, path: string, icon: LucideIcon, available: boolean, summary: string, plans: string[] = []): ModuleDef => ({ key, label, path, icon, available, summary, plans });

/** UI modules from PROJECT.md section 7, in order (plus Email). */
export const MODULES: ModuleDef[] = [
  m("command-center", "Command Center", "/", Gauge, true, "Operational overview of the active workspace."),
  m("agents", "AI Agents", "/agents", Bot, false, "Configure and supervise the AI agents that research, plan, write and report.", ["Agent roster with roles and permissions", "Run history and approvals", "Per-agent budgets and model routing"]),
  m("products", "Products", "/products", Boxes, true, "Products and their marketing profiles."),
  m("market-intelligence", "Market Intelligence", "/market-intelligence", Radar, true, "Collect and summarize market signals for each product."),
  m("competitors", "Competitor Analysis", "/competitors", Swords, true, "Track competitors and compare positioning."),
  m("campaigns", "Marketing Campaigns", "/campaigns", Megaphone, true, "Plan, approve and track campaigns."),
  m("content", "Content Studio", "/content", PenTool, true, "Draft, review and approve marketing content.", ["Multi-format drafts", "Brand voice checks", "Human review before publishing"]),
  m("calendar", "Publishing Calendar", "/calendar", CalendarDays, true, "Schedule approved content across channels.", ["Calendar and queue views", "Scheduling with policy checks", "Emergency-stop aware publishing"]),
  m("social", "Social Media", "/social", Share2, false, "Connect social accounts and manage posts.", ["Official OAuth account connections", "Post queue and status", "Engagement inbox"]),
  m("seo", "SEO Management", "/seo", Search, true, "Audit and improve search visibility."),
  m("leads", "Leads and Customers", "/leads", Users, true, "Track leads and customers produced by marketing."),
  m("email", "Email", "/email", Mail, true, "Consent-based newsletters, lists, signup forms and imports."),
  m("analytics", "Analytics", "/analytics", BarChart3, true, "Measure results with real, attributable data.", ["Channel and campaign reporting", "Scheduled reports", "Data export"]),
  m("automation", "Automation Workflows", "/automation", Workflow, false, "Compose policy-controlled automations.", ["Triggers and actions", "Approval gates", "Run logs"]),
  m("integrations", "Integrations", "/integrations", Plug, false, "Connect third-party services through official authentication.", ["Provider catalog", "Connection health", "Scoped credentials by reference"]),
  m("knowledge", "Knowledge Base", "/knowledge", BookOpen, false, "Store product knowledge that agents can cite.", ["Document ingestion", "Semantic search", "Per-tenant isolation"]),
  m("audit", "Activity and Audit Logs", "/audit", ScrollText, false, "Review who did what, and what automation did.", ["Searchable audit trail", "Export", "Retention controls"]),
  m("health", "System Health", "/health", HeartPulse, false, "Operational health of services, queues and providers.", ["Service status", "Queue depth", "Provider health history"]),
  m("settings", "Settings", "/settings", Settings, true, "Workspaces, members, AI providers and emergency stop."),
];

export const NOT_AVAILABLE = MODULES.filter((x) => !x.available);
