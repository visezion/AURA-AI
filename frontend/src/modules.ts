import { BarChart3, Boxes, Gauge, Megaphone, PenTool, Radar, Settings, Users, type LucideIcon } from "lucide-react";

export type ModuleDef = {
  key: string;
  label: string;
  path: string;
  icon: LucideIcon;
  /** true when a backend exists and a real page is implemented */
  available: boolean;
  summary: string;
  plans: string[];
  /** other paths that belong to this module (shown as tabs inside it) */
  also: string[];
};

const m = (key: string, label: string, path: string, icon: LucideIcon, available: boolean, summary: string, plans: string[] = [], also: string[] = []): ModuleDef => ({ key, label, path, icon, available, summary, plans, also });

/** Primary navigation: few entries; related pages appear as tabs inside a module. */
export const MODULES: ModuleDef[] = [
  m("command-center", "Home", "/", Gauge, true, "What AURA did, what needs you, and what is next."),
  m("products", "Products", "/products", Boxes, true, "Your products, their profiles and the knowledge agents cite."),
  m("research", "Research", "/market-intelligence", Radar, true, "Market, competitor and SEO research with sources.", [], ["/competitors", "/seo"]),
  m("campaigns", "Campaigns", "/campaigns", Megaphone, true, "Plan campaigns, let autopilot run them and test variants.", [], ["/experiments"]),
  m("content", "Content", "/content", PenTool, true, "Drafts, approvals and the publishing calendar.", [], ["/calendar"]),
  m("audience", "Audience", "/leads", Users, true, "Leads, contacts and consent-based email.", [], ["/email"]),
  m("analytics", "Analytics", "/analytics", BarChart3, true, "Results from real, attributable data."),
  m("settings", "Settings", "/settings", Settings, true, "Connections, AI, team, activity and system health."),
];

