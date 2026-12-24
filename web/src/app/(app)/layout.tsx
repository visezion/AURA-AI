import { CalendarDays, Home, Megaphone, Package, PenLine, Sparkles, Users } from "lucide-react";
import type { ReactNode } from "react";
import { NavLink } from "@/components/client";
import { aiConfigured } from "@/lib/generate";

export const dynamic = "force-dynamic";

const NAV = [
  { href: "/", label: "Home", icon: Home },
  { href: "/products", label: "Products", icon: Package },
  { href: "/campaigns", label: "Campaigns", icon: Megaphone },
  { href: "/content", label: "Content", icon: PenLine },
  { href: "/calendar", label: "Calendar", icon: CalendarDays },
  { href: "/leads", label: "Leads", icon: Users },
];

export default function AppLayout({ children }: { children: ReactNode }) {
  const ai = aiConfigured();
  return (
    <div className="flex min-h-screen flex-col md:flex-row">
      <aside className="border-b border-stone-200 bg-white md:sticky md:top-0 md:h-screen md:w-60 md:shrink-0 md:border-r md:border-b-0 dark:border-stone-800 dark:bg-stone-900">
        <div className="flex h-full flex-col gap-6 p-4">
          <div className="flex items-center gap-2 px-2 pt-1">
            <span className="grid size-8 place-items-center rounded-lg bg-teal-700 text-white">
              <Sparkles className="size-4" aria-hidden />
            </span>
            <span className="text-lg font-semibold tracking-tight">Aura</span>
          </div>
          <nav aria-label="Main" className="flex gap-1 overflow-x-auto md:flex-col">
            {NAV.map(({ href, label, icon: Icon }) => (
              <NavLink key={href} href={href}>
                <Icon className="size-4 shrink-0" aria-hidden />
                {label}
              </NavLink>
            ))}
          </nav>
          <div className="mt-auto hidden rounded-lg bg-stone-50 p-3 text-xs text-stone-600 md:block dark:bg-stone-800 dark:text-stone-300">
            <p className="font-medium text-stone-800 dark:text-stone-100">Writing engine</p>
            <p className="mt-1">
              {ai
                ? "Claude is connected and writes your drafts."
                : "Templates write your drafts. Set AURA_ANTHROPIC_API_KEY to let Claude write them."}
            </p>
          </div>
        </div>
      </aside>
      <main className="min-w-0 flex-1 px-5 py-8 md:px-10">
        <div className="mx-auto max-w-6xl">{children}</div>
      </main>
    </div>
  );
}
