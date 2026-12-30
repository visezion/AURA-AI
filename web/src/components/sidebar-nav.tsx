"use client";

import {
  BarChart3,
  BookOpen,
  Bot,
  Building2,
  Cable,
  CalendarDays,
  ChevronDown,
  Clapperboard,
  Coins,
  Compass,
  Cpu,
  DatabaseBackup,
  DownloadCloud,
  FlaskConical,
  Globe,
  GraduationCap,
  Handshake,
  HeartPulse,
  History,
  Home,
  Inbox,
  Kanban,
  KeyRound,
  Lightbulb,
  Megaphone,
  Menu,
  MessageCircleReply,
  MessagesSquare,
  Network,
  Package,
  Palette,
  PenLine,
  Radar,
  Route,
  ScrollText,
  Search,
  SearchCheck,
  ShieldCheck,
  Sprout,
  Swords,
  Target,
  TrendingUp,
  Users,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { NavLink } from "@/components/client";

type NavItem = { href: string; label: string; icon: LucideIcon };
type NavGroup = { title: string; items: NavItem[] };

// Core daily items: always visible at the top.
const CORE: NavItem[] = [
  { href: "/", label: "Home", icon: Home },
  { href: "/talk", label: "Talk to the CMO", icon: MessagesSquare },
  { href: "/teach", label: "Teach Aura", icon: GraduationCap },
  { href: "/approvals", label: "Approvals", icon: Inbox },
  { href: "/products", label: "Products", icon: Package },
  { href: "/content", label: "Content", icon: PenLine },
  { href: "/calendar", label: "Calendar", icon: CalendarDays },
  { href: "/comments", label: "Comments", icon: MessageCircleReply },
];

// Collapsible groups; the one holding the current page opens automatically.
const GROUPS: NavGroup[] = [
  {
    title: "Create",
    items: [
      { href: "/strategy", label: "Strategy Studio", icon: Compass },
      { href: "/campaigns", label: "Campaigns", icon: Megaphone },
      { href: "/publishing", label: "Publishing Studio", icon: Globe },
      { href: "/creative", label: "Creative Studio", icon: Palette },
    ],
  },
  {
    title: "Grow",
    items: [
      { href: "/growth", label: "Growth Lab", icon: Sprout },
      { href: "/audience", label: "Audience growth", icon: TrendingUp },
      { href: "/experiments", label: "Experiments", icon: FlaskConical },
      { href: "/acquisition", label: "Customer Acquisition", icon: Handshake },
      { href: "/pipeline", label: "Pipeline", icon: Kanban },
      { href: "/leads", label: "Leads", icon: Users },
    ],
  },
  {
    title: "Results",
    items: [
      { href: "/analytics", label: "Analytics", icon: BarChart3 },
      { href: "/revenue", label: "Revenue", icon: Wallet },
      { href: "/journey", label: "Customer Journey", icon: Route },
      { href: "/decisions", label: "Decision Timeline", icon: History },
      { href: "/department", label: "AI Department", icon: Network },
      { href: "/agents", label: "Agent runs", icon: Bot },
    ],
  },
  {
    title: "Insights",
    items: [
      { href: "/market", label: "Market Radar", icon: Radar },
      { href: "/competitors", label: "Competitors", icon: Swords },
      { href: "/opportunities", label: "Opportunities", icon: Target },
      { href: "/product-intel", label: "Product Intelligence", icon: Lightbulb },
      { href: "/seo", label: "SEO Intelligence", icon: SearchCheck },
      { href: "/knowledge", label: "Knowledge", icon: BookOpen },
    ],
  },
  {
    title: "Settings",
    items: [
      { href: "/settings/ai", label: "AI", icon: Cpu },
      { href: "/settings/connections", label: "Connections", icon: Cable },
      { href: "/settings/branding", label: "Branding", icon: Palette },
      { href: "/settings/news-shorts", label: "News Shorts", icon: Clapperboard },
      { href: "/settings/organization", label: "Organization", icon: Building2 },
      { href: "/settings/research", label: "Research sources", icon: Search },
      { href: "/settings/api-keys", label: "API keys", icon: KeyRound },
      { href: "/settings/policies", label: "Policies", icon: ShieldCheck },
      { href: "/costs", label: "Costs", icon: Coins },
      { href: "/audit", label: "Audit", icon: ScrollText },
      { href: "/health", label: "System Health", icon: HeartPulse },
      { href: "/settings/updates", label: "Updates", icon: DownloadCloud },
      { href: "/settings/backup", label: "Backup & move", icon: DatabaseBackup },
    ],
  },
];

const STORAGE_KEY = "aura.sidebar.open";

function isActive(path: string, href: string) {
  return href === "/" ? path === "/" : path.startsWith(href);
}

export function SidebarNav() {
  const path = usePathname();
  const activeTitle = GROUPS.find((g) => g.items.some((i) => isActive(path, i.href)))?.title;
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [menu, setMenu] = useState(false);

  // Restore remembered open groups after hydration.
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Record<string, boolean>;
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setOpen(saved);
    } catch {
      /* ignore corrupt storage */
    }
  }, []);

  function toggle(title: string) {
    setOpen((cur) => {
      const next = { ...cur, [title]: !(cur[title] ?? title === activeTitle) };
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        /* storage unavailable */
      }
      return next;
    });
  }

  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        aria-expanded={menu}
        aria-controls="sidebar-menu"
        onClick={() => setMenu((m) => !m)}
        className="flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium text-stone-700 hover:bg-stone-100 md:hidden dark:text-stone-200 dark:hover:bg-stone-800"
      >
        <Menu className="size-4" aria-hidden /> Menu
      </button>
      <div id="sidebar-menu" className={`${menu ? "flex" : "hidden"} flex-col gap-3 md:flex`}
        onClick={(e) => {
          if ((e.target as HTMLElement).closest("a")) setMenu(false);
        }}
      >
        <nav aria-label="Main" className="flex flex-col gap-1">
          {CORE.map(({ href, label, icon: Icon }) => (
            <NavLink key={href} href={href}>
              <Icon className="size-4 shrink-0" aria-hidden />
              <span className="whitespace-nowrap">{label}</span>
            </NavLink>
          ))}
        </nav>
        {GROUPS.map((g) => {
          const isOpen = open[g.title] ?? g.title === activeTitle;
          const panel = `sidebar-group-${g.title.toLowerCase()}`;
          return (
            <nav key={g.title} aria-label={g.title} className="flex flex-col gap-1">
              <button
                type="button"
                aria-expanded={isOpen}
                aria-controls={panel}
                onClick={() => toggle(g.title)}
                className="flex items-center justify-between rounded-lg px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-stone-500 hover:bg-stone-100 hover:text-stone-800 dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
              >
                {g.title}
                <ChevronDown className={`size-4 transition-transform ${isOpen ? "rotate-180" : ""}`} aria-hidden />
              </button>
              {isOpen && (
                <div id={panel} className="flex flex-col gap-1">
                  {g.items.map(({ href, label, icon: Icon }) => (
                    <NavLink key={href} href={href}>
                      <Icon className="size-4 shrink-0" aria-hidden />
                      <span className="whitespace-nowrap">{label}</span>
                    </NavLink>
                  ))}
                </div>
              )}
            </nav>
          );
        })}
      </div>
    </div>
  );
}
