import { NavLink, Outlet } from "react-router-dom";

export type SectionTab = { to: string; label: string; end?: boolean };

/** Small tab bar for pages that share one navigation entry (for example Research: Market, Competitors, SEO). */
export function SectionTabs({ label, tabs }: { label: string; tabs: SectionTab[] }) {
  return (
    <>
      <nav className="tabs section-tabs" aria-label={label}>
        {tabs.map((t) => <NavLink key={t.to} to={t.to} end={t.end}>{t.label}</NavLink>)}
      </nav>
      <Outlet />
    </>
  );
}

export const RESEARCH_TABS: SectionTab[] = [
  { to: "/market-intelligence", label: "Market" },
  { to: "/competitors", label: "Competitors" },
  { to: "/seo", label: "SEO" },
];
export const CONTENT_TABS: SectionTab[] = [
  { to: "/content", label: "Drafts and approvals" },
  { to: "/calendar", label: "Calendar" },
];
export const ANALYTICS_TABS: SectionTab[] = [
  { to: "/analytics", label: "Analytics", end: true },
  { to: "/analytics/growth", label: "Growth" },
];
export const CAMPAIGN_TABS: SectionTab[] = [
  { to: "/campaigns", label: "Campaigns" },
  { to: "/experiments", label: "Experiments" },
];
export const AUDIENCE_TABS: SectionTab[] = [
  { to: "/leads", label: "Leads and contacts" },
  { to: "/email", label: "Email" },
];
