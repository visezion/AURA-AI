import { NavLink, Outlet } from "react-router-dom";
import { PageHeader } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import { canSeeAudit, canSeeHealth } from "../oversight/api";

const TABS: { to: string; label: string; show?: (role: string) => boolean }[] = [
  { to: "/settings/connections", label: "Connections" },
  { to: "/settings/workspaces", label: "Workspaces" },
  { to: "/settings/members", label: "Members and invitations" },
  { to: "/settings/ai", label: "AI providers and policy" },
  { to: "/settings/channels", label: "Channels" },
  { to: "/settings/email", label: "Email" },
  { to: "/settings/billing", label: "Billing" },
  { to: "/settings/support-access", label: "Support access" },
  { to: "/settings/access-tokens", label: "Access tokens" },
  { to: "/settings/feedback", label: "Feedback" },
  { to: "/settings/emergency", label: "Emergency stop" },
  { to: "/settings/activity", label: "Activity", show: canSeeAudit },
  { to: "/settings/ai-workforce", label: "AI workforce" },
  { to: "/settings/system", label: "System", show: canSeeHealth },
];

export function SettingsLayout() {
  const { role } = useScope();
  return (
    <>
      <PageHeader title="Settings" description="Organization-level configuration." />
      <nav className="tabs" aria-label="Settings sections">
        {TABS.filter((t) => !t.show || t.show(role)).map((t) => <NavLink key={t.to} to={t.to}>{t.label}</NavLink>)}
      </nav>
      <Outlet />
    </>
  );
}


