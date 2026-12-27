import type { ReactNode } from "react";
import type { Channel, PostStatus } from "@/db/schema";
import { CHANNEL_LABELS } from "@/lib/copy";

export const input =
  "w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm text-stone-900 shadow-sm outline-none transition placeholder:text-stone-400 focus:border-teal-600 focus:ring-2 focus:ring-teal-600/20 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-100";
export const label = "mb-1 block text-sm font-medium text-stone-700 dark:text-stone-300";
export const btn =
  "inline-flex items-center justify-center gap-2 rounded-lg px-3.5 py-2 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-60";
export const btnPrimary = `${btn} bg-teal-700 text-white shadow-sm hover:bg-teal-800`;
export const btnSecondary = `${btn} border border-stone-300 bg-white text-stone-800 hover:bg-stone-50 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-100 dark:hover:bg-stone-800`;
export const btnGhost = `${btn} px-2.5 py-1.5 text-stone-600 hover:bg-stone-100 dark:text-stone-300 dark:hover:bg-stone-800`;
export const btnDanger = `${btn} px-2.5 py-1.5 text-red-700 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950`;

export function PageHeader({ title, subtitle, action }: { title: string; subtitle?: string; action?: ReactNode }) {
  return (
    <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-stone-900 dark:text-stone-50">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-stone-500 dark:text-stone-400">{subtitle}</p>}
      </div>
      {action}
    </div>
  );
}

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <section
      className={`rounded-xl border border-stone-200 bg-white p-5 shadow-sm dark:border-stone-800 dark:bg-stone-900 ${className}`}
    >
      {children}
    </section>
  );
}

export function CardTitle({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-4 flex items-center justify-between gap-2">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-stone-500 dark:text-stone-400">{children}</h2>
      {action}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-lg border border-dashed border-stone-300 px-4 py-8 text-center text-sm text-stone-500 dark:border-stone-700 dark:text-stone-400">
      {children}
    </p>
  );
}

const STATUS_STYLES: Record<string, string> = {
  draft: "bg-stone-100 text-stone-700 dark:bg-stone-800 dark:text-stone-300",
  scheduled: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300",
  published: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
  planned: "bg-stone-100 text-stone-700 dark:bg-stone-800 dark:text-stone-300",
  active: "bg-teal-100 text-teal-800 dark:bg-teal-950 dark:text-teal-300",
  done: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
};

export function StatusBadge({ status }: { status: PostStatus | string }) {
  return (
    <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium capitalize ${STATUS_STYLES[status] ?? STATUS_STYLES.draft}`}>
      {status}
    </span>
  );
}

const CHANNEL_STYLES: Record<Channel, string> = {
  x: "bg-stone-900 text-white dark:bg-stone-100 dark:text-stone-900",
  mastodon: "bg-indigo-600 text-white",
  bluesky: "bg-sky-500 text-white",
  tiktok: "bg-stone-900 text-white dark:bg-stone-100 dark:text-stone-900",
  linkedin: "bg-sky-700 text-white",
  instagram: "bg-pink-600 text-white",
  facebook: "bg-blue-600 text-white",
  email: "bg-violet-600 text-white",
  blog: "bg-orange-600 text-white",
  threads: "bg-stone-800 text-white dark:bg-stone-200 dark:text-stone-900",
  youtube: "bg-red-600 text-white",
  pinterest: "bg-red-700 text-white",
  telegram: "bg-sky-600 text-white",
  reddit: "bg-orange-500 text-white",
  google_business: "bg-emerald-600 text-white",
};

export function ChannelBadge({ channel }: { channel: Channel }) {
  return (
    <span className={`inline-flex rounded-md px-1.5 py-0.5 text-[11px] font-semibold ${CHANNEL_STYLES[channel]}`}>
      {CHANNEL_LABELS[channel]}
    </span>
  );
}

export function formatDateTime(d: Date | null | undefined): string {
  if (!d) return "";
  return new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(d);
}

export function formatDate(d: Date | string | null | undefined): string {
  if (!d) return "";
  const date = typeof d === "string" ? new Date(`${d}T00:00:00`) : d;
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" }).format(date);
}

/** Value for <input type="datetime-local"> in the server's local time. */
export function toLocalInput(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
