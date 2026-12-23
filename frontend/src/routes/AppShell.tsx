import { ChevronDown, Grid2x2, Layers, LogOut, MessageSquare, Monitor, Moon, OctagonAlert, Search, Sun } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, NavLink, Outlet, useLocation } from "react-router-dom";
import { useAuth, useIdentity } from "../auth/AuthProvider";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { useAdminProbe } from "../features/admin/api";
import { AnnouncementBanner } from "../features/announcements/AnnouncementBanner";
import { FeedbackDialog } from "../features/feedback/FeedbackDialog";
import { HealthIndicator } from "../features/oversight/HealthIndicator";
import { AuraMark } from "../features/home/AuraMark";
import { useAutopilot } from "../features/home/autopilot";
import { initialsOf } from "../features/home/greeting";
import { ActivateDialog, useEmergencyStops } from "../features/settings/EmergencySettings";
import { SegmentedControl } from "../components/ui";
import { CommandPalette } from "./CommandPalette";
import { buildNav, DOCK_KEYS, inGroup } from "./nav";
import { useTenancy } from "../tenancy/TenancyProvider";
import { useTheme, type ThemePreference } from "../theme/ThemeProvider";
import { ShellActionsContext } from "./shellActions";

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
  const { active } = useTenancy();
  const [open, setOpen] = useState(false);
  const [feedback, setFeedback] = useState(false);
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
        <span className="avatar" aria-hidden="true">{initialsOf(label)}</span><span className="hide-sm user-name">{label}</span><ChevronDown size={15} aria-hidden="true" className="hide-sm" />
      </button>
      {open && (
        <div className="menu-pop">
          <ThemeToggle />
          <p className="small"><strong>{label}</strong>{identity.email && identity.email !== label ? <><br />{identity.email}</> : null}</p>
          {active && <button type="button" className="btn btn-secondary" onClick={() => { setOpen(false); setFeedback(true); }}><MessageSquare size={16} aria-hidden="true" /> Send feedback</button>}
          <button type="button" className="btn btn-secondary" onClick={() => void signOut()}><LogOut size={16} aria-hidden="true" /> Sign out</button>
        </div>
      )}
      {active && <FeedbackDialog open={feedback} tenantId={active.tenant_id} onClose={() => setFeedback(false)} />}
    </div>
  );
}

function WorkspaceSwitcher() {
  const { choices, active, setActive } = useTenancy();
  if (!active) return null;
  return (
    <div className="switcher">
      <Layers size={16} className="switcher-icon" aria-hidden="true" />
      <label htmlFor="ws-switch" className="sr-only">Workspace</label>
      <select id="ws-switch" value={`${active.tenant_id}|${active.workspace_id}`} onChange={(e) => { const [t, w] = e.target.value.split("|"); setActive(t, w); }}>
        {choices.map((c) => <option key={`${c.tenant_id}|${c.workspace_id}`} value={`${c.tenant_id}|${c.workspace_id}`}>{c.tenant_name} / {c.workspace_name}</option>)}
      </select>
      <ChevronDown size={15} className="switcher-chevron" aria-hidden="true" />
    </div>
  );
}

function AutopilotStatus() {
  const ap = useAutopilot();
  return (
    <span className={`autopilot is-${ap.state}`} role="status" title={ap.note}>
      <span className="autopilot-dot" aria-hidden="true" />
      <span className="autopilot-text">{ap.label}</span>
    </span>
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
  const [drawer, setDrawer] = useState(false);
  const [palette, setPalette] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const openPalette = (query = "") => { setPaletteQuery(query); setPalette(true); };
  const location = useLocation();
  useEffect(() => setDrawer(false), [location.pathname]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawer(false);
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); openPalette(); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  const adminProbe = useAdminProbe();
  const nav = buildNav({ admin: adminProbe.isSuccess });
  const dock = DOCK_KEYS.map((k) => nav.find((n) => n.key === k)).filter((n): n is NonNullable<typeof n> => !!n);

  return (
    <ShellActionsContext.Provider value={{ openPalette }}>
    <div className={`shell${drawer ? " drawer-open" : ""}`}>
      <a className="skip" href="#main">Skip to content</a>
      <aside className="sidebar" id="sidebar" aria-label="Primary">
        <div className="brand"><span className="brand-mark"><AuraMark size={24} /></span><span className="label">AURA AI</span></div>
        <nav aria-label="Modules">
          <ul>
            {nav.map((entry) => { const { key, label, path, icon: Icon, available, end } = entry; return (
              <li key={key}>
                <NavLink to={path} end={end} className={({ isActive }) => `nav-item${isActive || inGroup(entry, location.pathname) ? " active" : ""}`} aria-current={inGroup(entry, location.pathname) ? "page" : undefined}>
                  <Icon size={19} aria-hidden="true" /><span className="label">{label}</span>
                  {!available && <span className="soon label" title="Not available yet">soon</span>}
                </NavLink>
              </li>
            ); })}
          </ul>
        </nav>
      </aside>
      <header className="topbar">
        <Link to="/" className="top-brand" aria-label="AURA AI, home"><AuraMark size={30} /><span className="top-word">AURA AI</span></Link>
        <span className="top-div hide-sm" aria-hidden="true" />
        <WorkspaceSwitcher />
        <span className="top-div hide-md" aria-hidden="true" />
        <AutopilotStatus />
        <div className="spacer" />
        <button type="button" className="btn btn-secondary search-btn" onClick={() => openPalette()} aria-label="Jump to a page" aria-keyshortcuts="Control+K Meta+K">
          <Search size={16} aria-hidden="true" /><span className="label-text hide-sm">Jump to...</span><kbd className="hide-sm" aria-hidden="true">Ctrl K</kbd>
        </button>
        <HealthIndicator />
        <EmergencyControl />
        <span className="top-div hide-sm" aria-hidden="true" />
        <UserMenu />
      </header>
      {drawer && <div className="scrim" onClick={() => setDrawer(false)} aria-hidden="true" />}
      <div className="main-col">
        <AnnouncementBanner />
        <main id="main" tabIndex={-1} className="content">
          <div className="route-view" key={location.pathname}><ErrorBoundary resetKey={location.pathname}><Outlet /></ErrorBoundary></div>
        </main>
      </div>
      <nav className="dock" aria-label="Quick navigation">
        {dock.map((entry) => (
          <NavLink key={entry.key} to={entry.path} end={entry.end} className={({ isActive }) => (isActive || inGroup(entry, location.pathname) ? "active" : "")}><entry.icon size={20} aria-hidden="true" /><span>{entry.label.split(" ")[0]}</span></NavLink>
        ))}
        <button type="button" aria-controls="sidebar" aria-expanded={drawer} onClick={() => setDrawer(true)}><Grid2x2 size={20} aria-hidden="true" /><span>More</span></button>
      </nav>
      <CommandPalette open={palette} entries={nav} initialQuery={paletteQuery} onClose={() => setPalette(false)} />
    </div>
    </ShellActionsContext.Provider>
  );
}

