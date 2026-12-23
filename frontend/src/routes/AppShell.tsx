import { ChevronsLeft, ChevronsRight, Grid2x2, LogOut, Monitor, Moon, OctagonAlert, Search, Sparkles, Sun } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import { useAuth, useIdentity } from "../auth/AuthProvider";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { useAdminProbe } from "../features/admin/api";
import { AnnouncementBanner } from "../features/announcements/AnnouncementBanner";
import { HealthIndicator } from "../features/oversight/HealthIndicator";
import { ActivateDialog, useEmergencyStops } from "../features/settings/EmergencySettings";
import { SegmentedControl } from "../components/ui";
import { CommandPalette } from "./CommandPalette";
import { buildNav, DOCK_KEYS, inGroup } from "./nav";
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
    <SegmentedControl
      label="Theme"
      iconOnly
      value={preference}
      onChange={setPreference}
      options={THEMES.map(({ value, label, icon: Icon }) => ({ value, label, icon: <Icon size={16} aria-hidden="true" /> }))}
    />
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
      <button type="button" className="btn btn-ghost" aria-label={`Account menu: ${label}`} aria-expanded={open} aria-haspopup="true" onClick={() => setOpen(!open)}>
        <span className="avatar" aria-hidden="true">{label.slice(0, 1).toUpperCase()}</span><span className="hide-sm">{label}</span>
      </button>
      {open && (
        <div className="menu-pop">
          <ThemeToggle />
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
  const [palette, setPalette] = useState(false);
  const location = useLocation();
  useEffect(() => setDrawer(false), [location.pathname]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawer(false);
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setPalette(true); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  const adminProbe = useAdminProbe();
  const nav = buildNav({ admin: adminProbe.isSuccess });
  const dock = DOCK_KEYS.map((k) => nav.find((n) => n.key === k)).filter((n): n is NonNullable<typeof n> => !!n);
  const toggleCollapsed = () => { const next = !collapsed; setCollapsed(next); localStorage.setItem("aura.sidebar", next ? "collapsed" : "expanded"); };

  return (
    <div className={`shell${collapsed ? " collapsed" : ""}${drawer ? " drawer-open" : ""}`}>
      <a className="skip" href="#main">Skip to content</a>
      <aside className="sidebar" id="sidebar" aria-label="Primary">
        <div className="brand"><span className="brand-mark"><Sparkles size={20} aria-hidden="true" /></span><span className="label">AURA AI</span></div>
        <nav aria-label="Modules">
          <ul>
            {nav.map((entry) => { const { key, label, path, icon: Icon, available, end } = entry; return (
              <li key={key}>
                <NavLink to={path} end={end} className={({ isActive }) => `nav-item${isActive || inGroup(entry, location.pathname) ? " active" : ""}`} aria-current={inGroup(entry, location.pathname) ? "page" : undefined} title={collapsed ? label : undefined}>
                  <Icon size={19} aria-hidden="true" /><span className="label">{label}</span>
                  {!available && <span className="soon label" title="Not available yet">soon</span>}
                </NavLink>
              </li>
            ); })}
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
          <WorkspaceSwitcher />
          <div className="spacer" />
          <button type="button" className="btn btn-secondary search-btn" onClick={() => setPalette(true)} aria-label="Jump to a page" aria-keyshortcuts="Control+K Meta+K">
            <Search size={16} aria-hidden="true" /><span className="label-text hide-sm">Jump to...</span><kbd className="hide-sm" aria-hidden="true">Ctrl K</kbd>
          </button>
          <HealthIndicator />
          <EmergencyControl />
          <UserMenu />
        </header>
        <main id="main" tabIndex={-1} className="content">
          <ErrorBoundary resetKey={location.pathname}><Outlet /></ErrorBoundary>
        </main>
      </div>
      <nav className="dock" aria-label="Quick navigation">
        {dock.map((entry) => (
          <NavLink key={entry.key} to={entry.path} end={entry.end} className={({ isActive }) => (isActive || inGroup(entry, location.pathname) ? "active" : "")}><entry.icon size={20} aria-hidden="true" /><span>{entry.label.split(" ")[0]}</span></NavLink>
        ))}
        <button type="button" aria-controls="sidebar" aria-expanded={drawer} onClick={() => setDrawer(true)}><Grid2x2 size={20} aria-hidden="true" /><span>More</span></button>
      </nav>
      <CommandPalette open={palette} entries={nav} onClose={() => setPalette(false)} />
    </div>
  );
}

