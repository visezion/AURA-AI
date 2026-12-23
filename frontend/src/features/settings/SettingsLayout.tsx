import { NavLink, Outlet } from "react-router-dom";
import { PageHeader } from "../../components/ui";

const TABS = [
  { to: "/settings/connections", label: "Connections" },
  { to: "/settings/workspaces", label: "Workspaces" },
  { to: "/settings/members", label: "Members and invitations" },
  { to: "/settings/ai", label: "AI providers and policy" },
  { to: "/settings/channels", label: "Channels" },
  { to: "/settings/email", label: "Email" },
  { to: "/settings/billing", label: "Billing" },
  { to: "/settings/support-access", label: "Support access" },
  { to: "/settings/access-tokens", label: "Access tokens" },
  { to: "/settings/emergency", label: "Emergency stop" },
];

export function SettingsLayout() {
  return (
    <>
      <PageHeader title="Settings" description="Organization-level configuration." />
      <nav className="tabs" aria-label="Settings sections">
        {TABS.map((t) => <NavLink key={t.to} to={t.to}>{t.label}</NavLink>)}
      </nav>
      <Outlet />
    </>
  );
}
