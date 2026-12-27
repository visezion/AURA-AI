import Link from "next/link";
import type { ReactNode } from "react";

/** Small shared helpers for the command-center pages (server-safe). */

export function usd(micros: number | null | undefined): string {
  const v = Number(micros ?? 0) / 1_000_000;
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(v);
}

export function timeAgo(d: Date | null | undefined, now = Date.now()): string {
  if (!d) return "never";
  const s = Math.round((now - d.getTime()) / 1000);
  const abs = Math.abs(s);
  const unit = abs < 60 ? `${abs}s` : abs < 3600 ? `${Math.round(abs / 60)}m` : abs < 86_400 ? `${Math.round(abs / 3600)}h` : `${Math.round(abs / 86_400)}d`;
  return s >= 0 ? `${unit} ago` : `in ${unit}`;
}

export function prettyJson(value: unknown, max = 4000): string {
  if (value === null || value === undefined) return "";
  let text: string;
  try {
    text = JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  return text.length > max ? `${text.slice(0, max)}\n… (truncated, ${text.length - max} more characters)` : text;
}

const TONES = {
  green: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
  amber: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-300",
  violet: "bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-300",
  red: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
  grey: "bg-stone-100 text-stone-700 dark:bg-stone-800 dark:text-stone-300",
  teal: "bg-teal-100 text-teal-800 dark:bg-teal-950 dark:text-teal-300",
  sky: "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300",
} as const;
export type Tone = keyof typeof TONES;

export function Pill({ tone = "grey", children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${TONES[tone]}`}>{children}</span>;
}

const STATUS_TONE: Record<string, Tone> = {
  succeeded: "green",
  done: "green",
  published: "green",
  sent: "green",
  operational: "green",
  approved: "teal",
  running: "teal",
  executing: "teal",
  queued: "sky",
  scheduled: "sky",
  needs_approval: "amber",
  manual: "amber",
  simulated: "violet",
  blocked: "red",
  failed: "red",
  dead: "red",
  error: "red",
  rejected: "grey",
  cancelled: "grey",
  skipped: "grey",
  pending: "grey",
  draft: "grey",
};

export function StatePill({ status }: { status: string }) {
  return <Pill tone={STATUS_TONE[status] ?? "grey"}>{status.replace(/_/g, " ")}</Pill>;
}

const KNOWLEDGE_TONE: Record<string, Tone> = { verified: "green", assumption: "amber", recommendation: "violet", unknown: "grey" };
export function KnowledgePill({ status }: { status: string }) {
  return <Pill tone={KNOWLEDGE_TONE[status] ?? "grey"}>{status}</Pill>;
}

export const CHANNEL_NAMES: Record<string, string> = {
  x: "X",
  linkedin: "LinkedIn",
  instagram: "Instagram",
  facebook: "Facebook",
  mastodon: "Mastodon",
  tiktok: "TikTok",
  email: "Email",
  blog: "Blog",
  threads: "Threads",
  youtube: "YouTube",
  pinterest: "Pinterest",
  telegram: "Telegram",
  reddit: "Reddit",
  google_business: "Google Business Profile",
};
export function ChannelTag({ channel }: { channel: string }) {
  return (
    <span className="inline-flex rounded-md bg-stone-800 px-1.5 py-0.5 text-[11px] font-semibold text-white dark:bg-stone-200 dark:text-stone-900">
      {CHANNEL_NAMES[channel] ?? channel}
    </span>
  );
}

export const AGENT_NAMES: Record<string, string> = {
  orchestrator: "Orchestrator",
  market: "Market Intelligence",
  strategy: "Marketing Strategy",
  content: "Content & Publishing",
  sales: "Sales & Business Development",
  performance: "Performance & Optimization",
};

export const pillLink = (active: boolean) =>
  `rounded-full border px-3 py-1 text-sm transition ${
    active
      ? "border-teal-700 bg-teal-700 text-white"
      : "border-stone-300 bg-white text-stone-700 hover:bg-stone-50 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200 dark:hover:bg-stone-800"
  }`;

export function ProductPills({
  basePath,
  list,
  selected,
  extra = "",
}: {
  basePath: string;
  list: { id: number; name: string }[];
  selected: number | null;
  extra?: string;
}) {
  if (list.length < 2) return null;
  const q = (id?: number) => {
    const parts = [id ? `product=${id}` : "", extra].filter(Boolean).join("&");
    return parts ? `${basePath}?${parts}` : basePath;
  };
  return (
    <nav aria-label="Filter by product" className="mb-5 flex flex-wrap gap-2">
      <Link href={q()} className={pillLink(!selected)} aria-current={!selected ? "page" : undefined}>
        All products
      </Link>
      {list.map((p) => (
        <Link key={p.id} href={q(p.id)} className={pillLink(selected === p.id)} aria-current={selected === p.id ? "page" : undefined}>
          {p.name}
        </Link>
      ))}
    </nav>
  );
}

export function parseId(v: string | undefined): number | null {
  return v && /^\d+$/.test(v) ? Number(v) : null;
}

export function Callout({ tone = "amber", title, children }: { tone?: "amber" | "red" | "violet" | "teal"; title: string; children: ReactNode }) {
  const styles = {
    amber: "border-amber-300 bg-amber-50 text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100",
    red: "border-red-300 bg-red-50 text-red-950 dark:border-red-800 dark:bg-red-950/40 dark:text-red-100",
    violet: "border-violet-300 bg-violet-50 text-violet-950 dark:border-violet-800 dark:bg-violet-950/40 dark:text-violet-100",
    teal: "border-teal-300 bg-teal-50 text-teal-950 dark:border-teal-800 dark:bg-teal-950/40 dark:text-teal-100",
  }[tone];
  return (
    <div role="note" className={`mb-5 rounded-xl border px-4 py-3 text-sm ${styles}`}>
      <p className="font-semibold">{title}</p>
      <div className="mt-1">{children}</div>
    </div>
  );
}

export const th = "px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-stone-500 dark:text-stone-400";
export const td = "px-3 py-2 align-top text-sm text-stone-800 dark:text-stone-200";
export const tableWrap = "overflow-x-auto rounded-lg border border-stone-200 dark:border-stone-800";
export const tableCls = "min-w-full divide-y divide-stone-200 dark:divide-stone-800";
export const rowCls = "divide-y divide-stone-100 dark:divide-stone-800";
