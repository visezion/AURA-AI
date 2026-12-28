import { and, eq, sql } from "drizzle-orm";
import { DownloadCloud } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { BrandMark, ThemeStyle } from "@/components/brand";
import { SidebarNav } from "@/components/sidebar-nav";
import { ThemeToggle } from "@/components/theme-toggle";
import { brandIcons, resolveBrand } from "@/server/branding";
import { getDb } from "@/db";
import { aiModels, type Mode } from "@/db/schema";
import { getSession, requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { availableUpdate, currentVersion } from "@/server/updates";

export const dynamic = "force-dynamic";

/** Browser tab titles use the app name from Settings › Branding. */
export async function generateMetadata(): Promise<Metadata> {
  const s = await getSession();
  const brand = resolveBrand(s?.organization.branding, s?.organization.name);
  return { title: { default: brand.appName, template: `%s · ${brand.appName}` }, icons: brandIcons(brand) };
}

const AUTONOMY_LABELS: Record<number, string> = {
  1: "Research only",
  2: "Prepare campaigns",
  3: "Execute within policy",
  4: "Run experiments",
  5: "Autonomous growth",
};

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
  const brand = resolveBrand(org.branding, org.name);
  // Owners and admins hear about new releases on every page; the check is cached and never blocks rendering.
  const update = hasRole(s.role, "admin") ? await availableUpdate() : null;

  return (
    <div className="flex min-h-screen flex-col md:flex-row">
      <aside className="border-b border-stone-200 bg-white md:sticky md:top-0 md:h-screen md:w-60 md:shrink-0 md:overflow-y-auto md:border-r md:border-b-0 dark:border-stone-800 dark:bg-stone-900">
        <div className="flex h-full flex-col gap-4 p-4">
          <ThemeStyle color={brand.color} />
          <Link href="/" className="px-2 pt-1">
            <BrandMark brand={brand} size="sm" />
          </Link>
          <SidebarNav />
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
        {update && (
          <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1 bg-teal-700 px-5 py-2 text-sm text-white md:px-10">
            <DownloadCloud className="size-4 shrink-0" aria-hidden />
            <span>
              <span className="font-semibold">Aura {update.tag} is available.</span> This server runs {currentVersion()}.
            </span>
            <Link href="/settings/updates" className="ml-auto rounded-lg bg-white px-3 py-1 text-xs font-semibold text-teal-800 hover:bg-teal-50">
              View and update
            </Link>
          </div>
        )}
        <header className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-stone-200 bg-white px-5 py-3 text-sm md:px-10 dark:border-stone-800 dark:bg-stone-900">
          <span className="font-semibold text-stone-900 dark:text-stone-50">{org.name}</span>
          <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${pill.className}`}>{pill.label}</span>
          <Link
            href="/settings/organization"
            title="Autonomy level (change in Settings › Organization)"
            className="rounded-full border border-stone-200 px-2.5 py-0.5 text-xs font-medium text-stone-700 hover:bg-stone-50 dark:border-stone-700 dark:text-stone-200 dark:hover:bg-stone-800"
          >
            Autonomy {org.autonomyLevel} · {AUTONOMY_LABELS[org.autonomyLevel] ?? "Custom"}
          </Link>
          {org.zeroBudget && (
            <Link
              href="/settings/organization"
              title="Zero-budget growth: free and organic channels first, no paid promotion"
              className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-semibold text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200"
            >
              Zero budget
            </Link>
          )}
          {org.emergencyStop ? (
            <span className="rounded-full bg-red-700 px-2.5 py-0.5 text-xs font-semibold text-white">Emergency stop</span>
          ) : org.paused ? (
            <span className="rounded-full bg-amber-400 px-2.5 py-0.5 text-xs font-semibold text-amber-950">Paused</span>
          ) : null}
          <div className="ml-auto flex items-center gap-3 text-stone-600 dark:text-stone-300">
            <ThemeToggle />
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
          <div className="mx-auto max-w-[110rem]">{children}</div>
        </div>
      </main>
    </div>
  );
}
