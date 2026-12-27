import type { Metadata } from "next";
import Link from "next/link";
import { and, eq, inArray } from "drizzle-orm";
import { Callout } from "@/components/cc";
import { Card, CardTitle, ChannelBadge, Empty, PageHeader, btnSecondary, formatDateTime } from "@/components/ui";
import { getDb } from "@/db";
import { connectors, type Channel, type ConnectorKind } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { CHANNEL_KINDS } from "@/server/connectors/registry";
import { AUDIENCE_KINDS, audienceSummary } from "@/server/social/audience";
import { MIN_GROUP_POSTS, NEVER_DO, loadPlaybooks } from "@/server/social/playbook";
import { CADENCE_MIN_AUTONOMY, DAILY_POSTS, VIDEO_CHANNELS } from "@/server/social/cadence";
import { checkFollowersNow } from "./actions";

export const metadata: Metadata = { title: "Audience growth" };
export const dynamic = "force-dynamic";

const SOCIAL: Channel[] = ["bluesky", "mastodon", "threads", "linkedin", "facebook", "instagram", "x", "tiktok", "youtube", "pinterest", "telegram", "reddit", "blog"];
const kindChannel = (kind: ConnectorKind): Channel | null => SOCIAL.find((c) => CHANNEL_KINDS[c].includes(kind)) ?? null;
const hour = (h: number) => `${String(h).padStart(2, "0")}:00 UTC`;

function Delta({ v }: { v: number | null }) {
  if (v === null) return <span className="text-stone-400 dark:text-stone-500">not yet</span>;
  const tone = v > 0 ? "text-teal-700 dark:text-teal-300" : v < 0 ? "text-red-700 dark:text-red-400" : "text-stone-600 dark:text-stone-400";
  return <span className={`font-medium tabular-nums ${tone}`}>{v > 0 ? `+${v}` : v}</span>;
}

export default async function AudiencePage({ searchParams }: { searchParams: Promise<{ note?: string; failed?: string }> }) {
  const sp = await searchParams;
  const { organization, role } = await requireSession();
  const db = await getDb();
  const rows = await db
    .select({ id: connectors.id, kind: connectors.kind, name: connectors.name, status: connectors.status })
    .from(connectors)
    .where(and(eq(connectors.organizationId, organization.id), inArray(connectors.kind, ["bluesky", "mastodon", "threads", "linkedin", "facebook", "instagram", "x", "tiktok", "youtube", "pinterest", "telegram", "reddit", "devto", "hashnode", "wordpress"])));
  const accounts = rows.map((r) => ({ ...r, channel: kindChannel(r.kind) })).filter((r): r is typeof r & { channel: Channel } => r.channel !== null);
  const [audience, playbooks] = await Promise.all([
    audienceSummary(db, organization.id),
    loadPlaybooks(db, organization.id, [...new Set(accounts.filter((a) => a.status === "operational").map((a) => a.channel))]),
  ]);
  const byConnector = new Map(audience.map((a) => [a.connectorId, a]));
  const total = audience.reduce((n, a) => n + a.followers, 0);
  const week = audience.reduce<number | null>((n, a) => {
    const c = a.change(7);
    return c === null ? n : (n ?? 0) + c;
  }, null);
  const canCheck = hasRole(role, "admin");

  return (
    <div className="space-y-6">
      <PageHeader
        title="Audience growth"
        subtitle="Followers on every connected account, and what Aura has learned about getting reach on each platform. Every post the agents write follows these playbooks."
        action={
          canCheck && accounts.length ? (
            <form action={checkFollowersNow}>
              <button className={btnSecondary}>Check followers now</button>
            </form>
          ) : undefined
        }
      />

      {sp.note && (
        <p role="status" className={`rounded-lg px-3 py-2 text-sm ${sp.failed === "1" ? "bg-amber-50 text-amber-900 dark:bg-amber-950/50 dark:text-amber-100" : "bg-teal-50 text-teal-900 dark:bg-teal-950/50 dark:text-teal-100"}`}>
          {sp.note.slice(0, 600)}
        </p>
      )}

      {!accounts.length ? (
        <Card>
          <Empty>
            No social accounts are connected yet. <Link className="text-teal-700 underline dark:text-teal-300" href="/settings/connections">Connect one</Link> and Aura starts measuring followers and learning what gets reach.
          </Empty>
        </Card>
      ) : (
        <Card>
          <CardTitle>
            Followers{audience.length ? ` · ${total} in total` : ""}
            {week !== null && (
              <span className="ml-2 text-sm font-normal text-stone-500 dark:text-stone-400">
                (<Delta v={week} /> this week)
              </span>
            )}
          </CardTitle>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-stone-500 dark:text-stone-400">
                <tr className="border-b border-stone-200 dark:border-stone-800">
                  <th className="py-2 pr-4 font-medium">Account</th>
                  <th className="py-2 pr-4 text-right font-medium">Followers</th>
                  <th className="py-2 pr-4 text-right font-medium">7 days</th>
                  <th className="py-2 pr-4 text-right font-medium">30 days</th>
                  <th className="py-2 pr-4 text-right font-medium">Posts on account</th>
                  <th className="py-2 font-medium">Last checked</th>
                </tr>
              </thead>
              <tbody>
                {accounts.map((c) => {
                  const a = byConnector.get(c.id);
                  const measurable = AUDIENCE_KINDS.includes(c.kind);
                  return (
                    <tr key={c.id} className="border-b border-stone-100 last:border-0 dark:border-stone-800/60">
                      <td className="py-2.5 pr-4">
                        <div className="flex items-center gap-2">
                          <ChannelBadge channel={c.channel} />
                          <span className="text-stone-800 dark:text-stone-200">{a?.account || c.name}</span>
                          {c.status !== "operational" && <span className="text-xs text-amber-700 dark:text-amber-400">({c.status.replace("_", " ")})</span>}
                        </div>
                      </td>
                      {a ? (
                        <>
                          <td className="py-2.5 pr-4 text-right font-semibold tabular-nums text-stone-900 dark:text-stone-50">{a.followers}</td>
                          <td className="py-2.5 pr-4 text-right"><Delta v={a.change(7)} /></td>
                          <td className="py-2.5 pr-4 text-right"><Delta v={a.change(30)} /></td>
                          <td className="py-2.5 pr-4 text-right tabular-nums text-stone-600 dark:text-stone-400">{a.posts ?? "-"}</td>
                          <td className="py-2.5 text-stone-500 dark:text-stone-400">{formatDateTime(a.checkedAt)}</td>
                        </>
                      ) : (
                        <td colSpan={5} className="py-2.5 text-stone-500 dark:text-stone-400">
                          {measurable
                            ? "Not checked yet. Aura reads it within the hour, or press Check followers now."
                            : "This platform does not share follower counts through its free API, so Aura cannot measure them."}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="mt-3 text-xs text-stone-500 dark:text-stone-400">Numbers come from each platform. The 7 and 30 day changes appear once Aura has a snapshot that old.</p>
        </Card>
      )}

      {[...playbooks.values()].filter((p) => p.guide).length > 0 && (
        <section aria-labelledby="playbooks" className="space-y-3">
          <h2 id="playbooks" className="text-lg font-semibold text-stone-900 dark:text-stone-50">
            Growth playbooks
          </h2>
          <div className="grid gap-4 lg:grid-cols-2">
            {[...playbooks.values()]
              .filter((p) => p.guide)
              .map((p) => (
                <Card key={p.channel}>
                  <CardTitle>
                    <span className="flex items-center gap-2">
                      <ChannelBadge channel={p.channel} /> {p.guide!.name}
                    </span>
                  </CardTitle>
                  <dl className="grid grid-cols-3 gap-3 text-sm">
                    <div>
                      <dt className="text-stone-500 dark:text-stone-400">Posts per day</dt>
                      <dd className="font-medium text-stone-900 dark:text-stone-100">
                        {DAILY_POSTS[p.channel] ?? "-"}
                        {VIDEO_CHANNELS.includes(p.channel) && <span className="text-xs font-normal text-stone-500 dark:text-stone-400"> (1 with video)</span>}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-stone-500 dark:text-stone-400">Posting time</dt>
                      <dd className="font-medium text-stone-900 dark:text-stone-100">
                        {hour(p.bestHourUtc)} <span className="text-xs font-normal text-stone-500 dark:text-stone-400">({p.hourSource === "measured" ? "measured" : "platform guidance"})</span>
                      </dd>
                    </div>
                    <div>
                      <dt className="text-stone-500 dark:text-stone-400">Hashtags</dt>
                      <dd className="font-medium text-stone-900 dark:text-stone-100">
                        {p.guide!.hashtags.min === p.guide!.hashtags.max ? p.guide!.hashtags.max : `${p.guide!.hashtags.min}-${p.guide!.hashtags.max}`} per post
                      </dd>
                    </div>
                  </dl>

                  <h3 className="mt-4 text-sm font-semibold text-stone-800 dark:text-stone-200">Measured on your account</h3>
                  {p.insights.length ? (
                    <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-stone-700 dark:text-stone-300">
                      {p.insights.map((i) => (
                        <li key={i.trait}>{i.text}</li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-1 text-sm text-stone-500 dark:text-stone-400">
                      Not enough evidence yet: {p.measuredPosts} post(s) with platform numbers in the last 90 days. Aura compares a trait once each side has {MIN_GROUP_POSTS} or more posts and one does clearly better.
                    </p>
                  )}

                  <h3 className="mt-4 text-sm font-semibold text-stone-800 dark:text-stone-200">Platform guidance</h3>
                  <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-stone-700 dark:text-stone-300">
                    {p.guide!.tips.map((t) => (
                      <li key={t}>{t}</li>
                    ))}
                    <li>Hashtags: {p.guide!.hashtags.style}.</li>
                  </ul>

                  {p.topPosts.length > 0 && (
                    <>
                      <h3 className="mt-4 text-sm font-semibold text-stone-800 dark:text-stone-200">Best posts so far</h3>
                      <ul className="mt-1 space-y-2 text-sm">
                        {p.topPosts.map((t) => (
                          <li key={t.id} className="rounded-lg bg-stone-50 px-3 py-2 text-stone-700 dark:bg-stone-800/60 dark:text-stone-300">
                            <span className="mr-2 text-xs font-semibold text-teal-700 dark:text-teal-300">score {t.score}</span>
                            {t.excerpt}
                            {t.url && (
                              <a href={t.url} target="_blank" rel="noreferrer" className="ml-2 text-xs text-teal-700 underline dark:text-teal-300">
                                open
                              </a>
                            )}
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                </Card>
              ))}
          </div>
        </section>
      )}

      <Callout tone="teal" title="Posting every day">
        From autonomy level {CADENCE_MIN_AUTONOMY}, Aura keeps every connected account posting several times a day at its best hours, with pictures and explainer videos, and keeps going every day while it learns what works. Each post still passes your social publishing policy, and AI spending stays within the daily AI budget.
      </Callout>

      <Callout tone="amber" title="What Aura will not do to grow">
        It will never {NEVER_DO.join(", ")}. Platforms limit or ban accounts for these, and they bring followers who never buy. Growth comes from useful posts at the right time, measured and improved every week.
      </Callout>
    </div>
  );
}
