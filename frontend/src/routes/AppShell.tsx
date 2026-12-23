import { ChevronsLeft, ChevronsRight, LogOut, Menu, Monitor, Moon, OctagonAlert, ShieldCheck, Sparkles, Sun, User } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import { useAuth, useIdentity } from "../auth/AuthProvider";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { useAdminProbe } from "../features/admin/api";
import { AnnouncementBanner } from "../features/announcements/AnnouncementBanner";
import { ActivateDialog, useEmergencyStops } from "../features/settings/EmergencySettings";
import { MODULES } from "../modules";
import { useTenancy } from "../tenancy/TenancyProvider";
import { useTheme, type ThemePreference } from "../theme/ThemeProvider";

const THEMES: { value: ThemePreference; label: string; icon: typeof Sun }[] = [
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
  { value: "system", label: "System", icon: Monitor },
];

function ThemeToggle() {
  const { preference, setPreference } = useTheme();
  return (
    <div className="seg" role="radiogroup" aria-label="Theme">
      {THEMES.map(({ value, label, icon: Icon }) => (
        <button key={value} type="button" role="radio" aria-checked={preference === value} aria-label={label} title={label} className={preference === value ? "on" : ""} onClick={() => setPreference(value)}>
          <Icon size={15} aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}

function UserMenu() {
  const identity = useIdentity();
  const { signOut } = useAuth();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setOpen(false); ref.current?.querySelector("button")?.focus(); } };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);
  const label = identity.display_name || identity.email || identity.subject;
  return (
    <div className="menu" ref={ref}>
      <button type="button" className="btn btn-ghost" aria-expanded={open} aria-haspopup="true" onClick={() => setOpen(!open)}>
        <User size={16} aria-hidden="true" /><span className="hide-sm">{label}</span>
      </button>
      {open && (
        <div className="menu-pop">
          <p className="small"><strong>{label}</strong>{identity.email && identity.email !== label ? <><br />{identity.email}</> : null}</p>
          <button type="button" className="btn btn-secondary" onClick={() => void signOut()}><LogOut size={16} aria-hidden="true" /> Sign out</button>
        </div>
      )}
    </div>
  );
}

function WorkspaceSwitcher() {
  const { choices, active, setActive } = useTenancy();
  if (!active) return null;
  return (
    <div className="switcher">
      <label htmlFor="ws-switch" className="sr-only">Workspace</label>
      <select id="ws-switch" value={`${active.tenant_id}|${active.workspace_id}`} onChange={(e) => { const [t, w] = e.target.value.split("|"); setActive(t, w); }}>
        {choices.map((c) => <option key={`${c.tenant_id}|${c.workspace_id}`} value={`${c.tenant_id}|${c.workspace_id}`}>{c.tenant_name} / {c.workspace_name}</option>)}
      </select>
    </div>
  );
}

function EmergencyControl() {
  const { active, isAdmin } = useTenancy();
  const [open, setOpen] = useState(false);
  const stops = useEmergencyStops(active?.tenant_id ?? "", isAdmin && !!active);
  if (!isAdmin || !active) return null;
  const engaged = (stops.data?.length ?? 0) > 0;
  return (
    <>
      {engaged ? (
        <NavLink to="/settings/emergency" className="btn btn-danger pulse"><OctagonAlert size={16} aria-hidden="true" /><span>Stop active</span></NavLink>
      ) : (
        <button type="button" className="btn btn-danger-outline" onClick={() => setOpen(true)}><OctagonAlert size={16} aria-hidden="true" /><span className="hide-sm">Emergency stop</span><span className="sr-only show-sm"> Emergency stop</span></button>
      )}
      <ActivateDialog open={open} tenantId={active.tenant_id} onClose={() => setOpen(false)} />
    </>
  );
}

export function AppShell() {
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("aura.sidebar") === "collapsed");
  const [drawer, setDrawer] = useState(false);
  const location = useLocation();
  useEffect(() => setDrawer(false), [location.pathname]);
  useEffect(() => {
    if (!drawer) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setDrawer(false);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [drawer]);
  const adminProbe = useAdminProbe();
  const toggleCollapsed = () => { const next = !collapsed; setCollapsed(next); localStorage.setItem("aura.sidebar", next ? "collapsed" : "expanded"); };

  return (
    <div className={`shell${collapsed ? " collapsed" : ""}${drawer ? " drawer-open" : ""}`}>
      <a className="skip" href="#main">Skip to content</a>
      <aside className="sidebar" id="sidebar">
        <div className="brand"><span className="brand-mark"><Sparkles size={18} aria-hidden="true" /></span><span className="label">AURA AI</span></div>
        <nav aria-label="Modules">
          <ul>
            {MODULES.map(({ key, label, path, icon: Icon, available }) => (
              <li key={key}>
                <NavLink to={path} end={path === "/"} className="nav-item" title={collapsed ? label : undefined}>
                  <Icon size={18} aria-hidden="true" /><span className="label">{label}</span>
                  {!available && <span className="soon label" title="Not available yet">soon</span>}
                </NavLink>
              </li>
            ))}
            {adminProbe.isSuccess && (
              <li>
                <NavLink to="/admin" className="nav-item" title={collapsed ? "Platform Admin" : undefined}>
                  <ShieldCheck size={18} aria-hidden="true" /><span className="label">Platform Admin</span>
                </NavLink>
              </li>
            )}
          </ul>
        </nav>
        <button type="button" className="collapse-btn" onClick={toggleCollapsed} aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}>
          {collapsed ? <ChevronsRight size={16} aria-hidden="true" /> : <ChevronsLeft size={16} aria-hidden="true" />}<span className="label">Collapse</span>
        </button>
      </aside>
      {drawer && <div className="scrim" onClick={() => setDrawer(false)} aria-hidden="true" />}
      <div className="main-col">
        <AnnouncementBanner />
        <header className="topbar">
          <button type="button" className="icon-btn mobile-only" aria-label="Open navigation" aria-controls="sidebar" aria-expanded={drawer} onClick={() => setDrawer(true)}><Menu size={20} /></button>
          <WorkspaceSwitcher />
          <div className="spacer" />
          <EmergencyControl />
          <ThemeToggle />
          <UserMenu />
        </header>
        <main id="main" tabIndex={-1} className="content">
          <ErrorBoundary resetKey={location.pathname}><Outlet /></ErrorBoundary>
        </main>
      </div>
    </div>
  );
}
