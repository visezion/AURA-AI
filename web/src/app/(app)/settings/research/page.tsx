import type { Metadata } from "next";
import { Card, CardTitle, PageHeader } from "@/components/ui";
import { requireSession } from "@/server/auth";
import { getDb } from "@/db";
import { availableSources } from "@/server/research/collect";
import { researchLogins } from "@/server/research/logins";

export const metadata: Metadata = { title: "Research sources" };
export const dynamic = "force-dynamic";

const ENV: Record<string, string> = {
  hackernews: "None (public API)",
  stackexchange: "STACKEXCHANGE_KEY (optional, raises quota)",
  github: "GITHUB_TOKEN (optional, raises rate limit)",
  mastodon: "None (public hashtag timelines)",
  reddit: "REDDIT_CLIENT_ID, REDDIT_CLIENT_SECRET",
  producthunt: "PRODUCT_HUNT_TOKEN",
  bluesky: "A connected Bluesky account, or BLUESKY_IDENTIFIER and BLUESKY_APP_PASSWORD",
  rss: "None (feeds you add)",
  web: "None (robots.txt is respected)",
};

export default async function ResearchSettingsPage() {
  const { organization } = await requireSession("admin");
  const sources = availableSources(await researchLogins(await getDb(), organization.id));
  return (
    <>
      <PageHeader
        title="Research sources"
        subtitle="Public, official APIs Aura uses to gather evidence. Credentials come from server environment variables or accounts you connected, and are never shown."
      />
      <Card>
        <CardTitle>Sources</CardTitle>
        <ul className="divide-y divide-stone-100 dark:divide-stone-800">
          {sources.map((s) => (
            <li key={s.id} className="flex flex-wrap items-start gap-x-4 gap-y-1 py-3 text-sm">
              <span className="w-40 font-medium">{s.label}</span>
              <span
                className={`rounded-full px-2 py-0.5 text-xs font-medium ${s.available ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300" : "bg-stone-100 text-stone-700 dark:bg-stone-800 dark:text-stone-300"}`}
              >
                {s.available ? "Available" : "Not configured"}
              </span>
              <span className="min-w-0 flex-1 text-stone-600 dark:text-stone-400">
                <span className="block">Needs: {ENV[s.id] ?? "None"}</span>
                {!s.available && <span className="block">{s.reason}</span>}
              </span>
            </li>
          ))}
        </ul>
      </Card>
    </>
  );
}
