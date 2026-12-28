import { headers } from "next/headers";
import type { Metadata } from "next";
import Link from "next/link";
import { Card, CardTitle, PageHeader } from "@/components/ui";
import { requireSession } from "@/server/auth";
import { redirectUriFor } from "@/server/oauth";
import { AURA_URL_LABELS, CONNECTION_GUIDES, type AuraUrlKey, type GuideLink } from "@/lib/connection-guide";

export const metadata: Metadata = { title: "Connection guide" };
export const dynamic = "force-dynamic";

const COST_CLASS: Record<string, string> = {
  Free: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
  "Free (limits)": "bg-stone-100 text-stone-700 dark:bg-stone-800 dark:text-stone-300",
  Paid: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300",
};
const REVIEW_LABEL = { none: "No review", optional: "Review optional", required: "Review needed" } as const;
const REVIEW_CLASS = {
  none: "text-stone-500 dark:text-stone-400",
  optional: "text-stone-600 dark:text-stone-300",
  required: "text-amber-700 dark:text-amber-300",
} as const;

const linkClass = "text-teal-700 hover:underline dark:text-teal-400";

function Ext({ link }: { link: GuideLink }) {
  return (
    <a href={link.url} target="_blank" rel="noreferrer" className={linkClass}>
      {link.label}
      <span aria-hidden> ↗</span>
    </a>
  );
}

function Mono({ label, value }: { label: string; value: string }) {
  return (
    <div className="mt-1.5 flex flex-wrap items-baseline gap-x-2 rounded-lg bg-stone-50 px-2.5 py-1.5 dark:bg-stone-800/60">
      <span className="text-xs font-medium text-stone-600 dark:text-stone-300">{label}</span>
      <code className="min-w-0 select-all break-all font-mono text-xs leading-5 text-stone-900 dark:text-stone-100">{value}</code>
    </div>
  );
}

function Heading({ children }: { children: React.ReactNode }) {
  return <h3 className="mb-1.5 mt-5 text-xs font-semibold uppercase tracking-wide text-stone-500 dark:text-stone-400">{children}</h3>;
}

export default async function ConnectionGuidePage() {
  await requireSession("admin");
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost:3000";
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  const origin = `${h.get("x-forwarded-proto") ?? (local ? "http" : "https")}://${host}`;
  const port = host.match(/:(\d+)$/)?.[1];
  const origin127 = local ? `http://127.0.0.1${port ? `:${port}` : ""}` : origin;
  const urls: Record<AuraUrlKey, string> = {
    home: `${origin}/about`,
    privacy: `${origin}/privacy`,
    terms: `${origin}/terms`,
    deletion: `${origin}/data-deletion`,
    icon: `${origin}/brand/aura-logo-1024.png`,
    redirectLinkedin: redirectUriFor("linkedin", origin),
    redirectTiktok: redirectUriFor("tiktok", origin),
    redirectX: redirectUriFor("x", origin127),
    redirectGoogle: redirectUriFor("search_console", origin),
  };

  return (
    <div id="top">
      <PageHeader
        title="Connection guide"
        subtitle="Step by step: how to get everything Aura needs for each platform. Every address below is this Aura's real address."
        action={
          <Link href="/settings/connections" className={linkClass}>
            ← Settings › Connections
          </Link>
        }
      />

      <div className="space-y-6">
        <Card>
          <CardTitle>Pick a platform</CardTitle>
          <ul className="flex flex-wrap gap-2">
            {CONNECTION_GUIDES.map((g) => (
              <li key={g.id}>
                <a
                  href={`#${g.id}`}
                  className="inline-flex items-center gap-2 rounded-full border border-stone-200 px-3 py-1 text-sm hover:border-teal-600 hover:text-teal-700 dark:border-stone-700 dark:hover:text-teal-400"
                >
                  <span className="font-medium">{g.name}</span>
                  <span className={`rounded-full px-1.5 py-0.5 text-xs font-medium ${COST_CLASS[g.cost]}`}>{g.cost}</span>
                  <span className={`text-xs ${REVIEW_CLASS[g.review]}`}>{REVIEW_LABEL[g.review]}</span>
                </a>
              </li>
            ))}
          </ul>
          <p className="mt-3 text-xs text-stone-500 dark:text-stone-400">
            Developer portals rename menus often. If a button is missing, use the official docs link in that section.
          </p>
        </Card>

        {CONNECTION_GUIDES.map((g) => (
          <Card key={g.id} className="scroll-mt-6">
            <div id={g.id} className="scroll-mt-6">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-lg font-semibold text-stone-900 dark:text-stone-50">{g.name}</h2>
                <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${COST_CLASS[g.cost]}`}>{g.cost}</span>
                <span className="rounded-full bg-stone-100 px-2 py-0.5 text-xs font-medium text-stone-700 dark:bg-stone-800 dark:text-stone-300">{g.difficulty}</span>
                <span className={`text-xs font-medium ${REVIEW_CLASS[g.review]}`}>{REVIEW_LABEL[g.review]}</span>
              </div>
              <p className="mt-1 text-sm text-stone-600 dark:text-stone-300">{g.summary}</p>
              <dl className="mt-3 grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[8rem_1fr]">
                <dt className="font-medium text-stone-700 dark:text-stone-200">Cost</dt>
                <dd className="text-stone-600 dark:text-stone-300">{g.costNote}</dd>
                <dt className="font-medium text-stone-700 dark:text-stone-200">Time</dt>
                <dd className="text-stone-600 dark:text-stone-300">{g.time}</dd>
                <dt className="font-medium text-stone-700 dark:text-stone-200">App review</dt>
                <dd className="text-stone-600 dark:text-stone-300">{g.reviewNote}</dd>
              </dl>

              <Heading>You need first</Heading>
              <ul className="list-disc space-y-0.5 pl-5 text-sm text-stone-600 dark:text-stone-300">
                {g.first.map((t) => (
                  <li key={t}>{t}</li>
                ))}
              </ul>

              <Heading>What Aura asks for</Heading>
              <ul className="list-disc space-y-0.5 pl-5 text-sm text-stone-600 dark:text-stone-300">
                {g.needs.map((t) => (
                  <li key={t}>{t}</li>
                ))}
              </ul>

              <Heading>Steps</Heading>
              <ol className="list-decimal space-y-3 pl-5 text-sm text-stone-700 marker:font-semibold marker:text-teal-700 dark:text-stone-200 dark:marker:text-teal-400">
                {g.steps.map((s, i) => (
                  <li key={i} className="pl-1">
                    <p>{s.text}</p>
                    {s.links && (
                      <p className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
                        {s.links.map((l) => (
                          <Ext key={l.url} link={l} />
                        ))}
                      </p>
                    )}
                    {s.copy?.map((k) => <Mono key={k} label={AURA_URL_LABELS[k]} value={urls[k]} />)}
                    {s.values?.map((v) => <Mono key={v.label + v.value} label={v.label} value={v.value} />)}
                  </li>
                ))}
              </ol>

              <Heading>Common errors</Heading>
              <ul className="space-y-1.5 text-sm">
                {g.errors.map((e) => (
                  <li key={e.problem}>
                    <span className="font-medium text-stone-800 dark:text-stone-100">{e.problem}.</span>{" "}
                    <span className="text-stone-600 dark:text-stone-300">{e.fix}</span>
                  </li>
                ))}
              </ul>

              {g.docs.length > 0 && (
                <>
                  <Heading>Official docs</Heading>
                  <p className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
                    {g.docs.map((l) => (
                      <Ext key={l.url} link={l} />
                    ))}
                  </p>
                </>
              )}
              {g.unverified && <p className="mt-3 text-xs text-stone-500 dark:text-stone-400">Not re-checked: {g.unverified}</p>}
              <p className="mt-4 text-sm">
                <Link href="/settings/connections" className={linkClass}>
                  Back to Settings › Connections
                </Link>{" "}
                <span className="text-stone-400">·</span>{" "}
                <a href="#top" className={linkClass}>
                  Top
                </a>
              </p>
            </div>
          </Card>
        ))}
      </div>
    </div>
  );
}
