import { and, eq, sql } from "drizzle-orm";
import {
  BarChart3,
  Bot,
  CalendarDays,
  Cable,
  Coins,
  Compass,
  Building2,
  Cpu,
  HeartPulse,
  Home,
  Inbox,
  Kanban,
  Megaphone,
  Package,
  PenLine,
  ScrollText,
  Sparkles,
  Users,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { NavLink } from "@/components/client";
import { getDb } from "@/db";
import { aiModels, type Mode } from "@/db/schema";
import { requireSession } from "@/server/auth";

export const dynamic = "force-dynamic";

type NavItem = { href: string; label: string; icon: LucideIcon };

const NAV: NavItem[] = [
  { href: "/", label: "Home", icon: Home },
  { href: "/agents", label: "Agents", icon: Bot },
  { href: "/approvals", label: "Approvals", icon: Inbox },
  { href: "/products", label: "Products", icon: Package },
  { href: "/campaigns", label: "Campaigns", icon: Megaphone },
  { href: "/content", label: "Content", icon: PenLine },
  { href: "/calendar", label: "Calendar", icon: CalendarDays },
  { href: "/intelligence", label: "Intelligence", icon: Compass },
  { href: "/pipeline", label: "Pipeline", icon: Kanban },
  { href: "/leads", label: "Leads", icon: Users },
  { href: "/analytics", label: "Analytics", icon: BarChart3 },
];

const SETTINGS: NavItem[] = [
  { href: "/settings/ai", label: "AI", icon: Cpu },
  { href: "/settings/connections", label: "Connections", icon: Cable },
  { href: "/settings/organization", label: "Organization", icon: Building2 },
  { href: "/costs", label: "Costs", icon: Coins },
  { href: "/audit", label: "Audit", icon: ScrollText },
  { href: "/health", label: "Health", icon: HeartPulse },
];

const MODE_PILL: Record<Mode, { label: string; className: string }> = {
  safe_test: { label: "Safe testing", className: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200" },
  manual: { label: "Manual", className: "bg-teal-100 text-teal-900 dark:bg-teal-950 dark:text-teal-200" },
  assisted: { label: "Assisted", className: "bg-teal-100 text-teal-900 dark:bg-teal-950 dark:text-teal-200" },
  autonomous: { label: "Autonomous", className: "bg-teal-700 text-white" },
};

export default async function AppLayout({ children }: { children: ReactNode }) {
  const s = await requireSession();
  const org = s.organization;
  const db = await getDb();
  const [{ n: modelCount }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(aiModels)
    .where(and(eq(aiModels.organizationId, org.id), eq(aiModels.enabled, true)));
  const pill = MODE_PILL[org.mode];

  return (
    <div className="flex min-h-screen flex-col md:flex-row">
      <aside className="border-b border-stone-200 bg-white md:sticky md:top-0 md:h-screen md:w-60 md:shrink-0 md:overflow-y-auto md:border-r md:border-b-0 dark:border-stone-800 dark:bg-stone-900">
        <div className="flex h-full flex-col gap-4 p-4">
          <div className="flex items-center gap-2 px-2 pt-1">
            <span className="grid size-8 place-items-center rounded-lg bg-teal-700 text-white">
              <Sparkles className="size-4" aria-hidden />
            </span>
            <span className="text-lg font-semibold tracking-tight">Aura</span>
          </div>
          <nav aria-label="Main" className="flex gap-1 overflow-x-auto md:flex-col md:overflow-visible">
            {NAV.map(({ href, label, icon: Icon }) => (
              <NavLink key={href} href={href}>
                <Icon className="size-4 shrink-0" aria-hidden />
                {label}
              </NavLink>
            ))}
          </nav>
          <nav aria-label="Settings" className="flex gap-1 overflow-x-auto md:flex-col md:overflow-visible">
            <p className="hidden px-3 pt-2 text-xs font-semibold uppercase tracking-wide text-stone-400 md:block">Settings</p>
            {SETTINGS.map(({ href, label, icon: Icon }) => (
              <NavLink key={href} href={href}>
                <Icon className="size-4 shrink-0" aria-hidden />
                {label}
              </NavLink>
            ))}
          </nav>
          <div className="mt-auto hidden rounded-lg bg-stone-50 p-3 text-xs text-stone-600 md:block dark:bg-stone-800 dark:text-stone-300">
            <p className="font-medium text-stone-800 dark:text-stone-100">AI model</p>
            <p className="mt-1">
              {modelCount > 0
                ? `${modelCount} ${modelCount === 1 ? "model is" : "models are"} enabled.`
                : "No AI model is set up. Agents write with templates until you add one in Settings › AI."}
            </p>
          </div>
        </div>
      </aside>
      <main className="min-w-0 flex-1">
        {(org.emergencyStop || org.paused) && (
          <div
            role="alert"
            className={`px-5 py-2 text-sm font-semibold md:px-10 ${org.emergencyStop ? "bg-red-700 text-white" : "bg-amber-400 text-amber-950"}`}
          >
            {org.emergencyStop
              ? "EMERGENCY STOP: nothing is posted or sent and no AI is called until an owner clears it."
              : "PAUSED: agents are not starting new work and scheduled jobs are waiting."}
          </div>
        )}
        <header className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-stone-200 bg-white px-5 py-3 text-sm md:px-10 dark:border-stone-800 dark:bg-stone-900">
          <span className="font-semibold text-stone-900 dark:text-stone-50">{org.name}</span>
          <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${pill.className}`}>{pill.label}</span>
          <div className="ml-auto flex items-center gap-3 text-stone-600 dark:text-stone-300">
            <Link href="/settings/account" className="rounded-lg px-2 py-1 hover:bg-stone-100 dark:hover:bg-stone-800" title="Your account">
              {s.user.email} <span className="text-xs text-stone-400">({s.role})</span>
            </Link>
            <form action="/logout" method="post">
              <button type="submit" className="rounded-lg px-2.5 py-1.5 text-sm font-medium text-stone-700 hover:bg-stone-100 dark:text-stone-200 dark:hover:bg-stone-800">
                Sign out
              </button>
            </form>
          </div>
        </header>
        <div className="px-5 py-8 md:px-10">
          <div className="mx-auto max-w-6xl">{children}</div>
        </div>
      </main>
    </div>
  );
}
