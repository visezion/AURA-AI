import type { Metadata } from "next";
import { and, desc, eq, like } from "drizzle-orm";
import { ConfirmButton } from "@/components/client";
import { Card, CardTitle, Empty, PageHeader, StatusBadge, btnSecondary, formatDateTime } from "@/components/ui";
import { getDb } from "@/db";
import { posts, type NewsShortsSettings } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { channelConnector } from "@/server/connectors/registry";
import { newsToday } from "@/server/shorts/stats";
import { NEWS_MAX, NEWS_START, clampPerDay } from "@/server/shorts/ramp";
import { NEWS_TOPIC_PREFIX } from "@/server/shorts/topic";
import { CATEGORY_NAMES, NETWORK_NAMES, NEWS_NETWORKS, chosenNetworks, networkCategories } from "@/server/shorts/networks";
import { NEWS_CATEGORIES } from "@/server/shorts/script";
import { DEFAULT_VOICE, VOICES } from "@/server/shorts/voices";
import { NewsShortsForm } from "./NewsShortsForm";
import { makeNewsShortNow } from "./actions";

export const metadata: Metadata = { title: "News Shorts" };
export const dynamic = "force-dynamic";

const VOICE_LABELS: Record<string, string> = {
  am_michael: "Michael (American, male)",
  am_adam: "Adam (American, male)",
  am_fenrir: "Fenrir (American, male, deep)",
  af_heart: "Heart (American, female)",
  af_bella: "Bella (American, female)",
  af_nicole: "Nicole (American, female, soft)",
  bf_emma: "Emma (British, female)",
  bm_george: "George (British, male)",
};

export default async function NewsShortsPage() {
  const s = await requireSession("viewer");
  const settings = (s.organization.newsShorts ?? {}) as NewsShortsSettings;
  const canEdit = hasRole(s.role, "admin");
  const canRun = hasRole(s.role, "editor");
  const db = await getDb();
  const connected = new Map<string, string>();
  for (const n of NEWS_NETWORKS) {
    const c = await channelConnector(db, s.organization.id, n, settings.productId ?? null).catch(() => null);
    if (c) connected.set(n, c.accountLabel);
  }
  const cats = networkCategories(settings);
  const live = chosenNetworks(cats).filter((n) => connected.has(n));
  const yt = connected.get("youtube");
  const channelTitle = yt?.replace(/^Channel\s+[“"]?|[”"]$/g, "") ?? "";
  const today = await newsToday(db, s.organization.id, settings.productId);
  const recent = settings.productId
    ? await db
        .select({ id: posts.id, channel: posts.channel, body: posts.body, status: posts.status, scheduledAt: posts.scheduledAt, publishedAt: posts.publishedAt, url: posts.externalUrl, metrics: posts.metrics, lastError: posts.lastError })
        .from(posts)
        .where(and(eq(posts.organizationId, s.organization.id), eq(posts.productId, settings.productId), like(posts.topic, `${NEWS_TOPIC_PREFIX}%`)))
        .orderBy(desc(posts.scheduledAt))
        .limit(24)
    : [];
  const perDay = clampPerDay(settings.perDay ?? NEWS_START);

  return (
    <>
      <PageHeader title="News Shorts" subtitle="Narrated trending-news videos that grow your pages on YouTube, TikTok, Facebook and more: made and scheduled by Aura every day. They promote the pages, never your products." />
      <div className="space-y-6">
        {!live.length && (
          <Card>
            <p className="text-sm text-amber-800 dark:text-amber-300">
              {connected.size
                ? "None of the networks with categories ticked below is connected: tick categories for a connected network, or connect one in Settings › Connections."
                : "Connect a video network (YouTube, TikTok, Facebook, Instagram, Telegram or Mastodon) in Settings › Connections first: the videos are posted there."}
            </p>
          </Card>
        )}
        <Card>
          <NewsShortsForm
            canEdit={canEdit}
            initial={{
              enabled: !!settings.enabled,
              channelName: settings.channelName ?? "",
              channelPlaceholder: channelTitle || s.organization.name,
              voice: settings.voice ?? DEFAULT_VOICE,
              voices: VOICES.map((id) => ({ id, label: VOICE_LABELS[id] ?? id })),
              hasPexels: !!settings.footage?.pexels,
              hasPixabay: !!settings.footage?.pixabay,
              hasCloudflare: !!settings.footage?.cfToken,
              categories: NEWS_CATEGORIES.map((id) => ({ id, label: CATEGORY_NAMES[id] })),
              networks: NEWS_NETWORKS.map((id) => ({ id, label: NETWORK_NAMES[id], account: connected.get(id) ?? null, chosen: cats[id] })),
            }}
          />
        </Card>
        <Card>
          <CardTitle
            action={
              canRun && settings.enabled && live.length ? (
                <form action={makeNewsShortNow}>
                  <ConfirmButton className={btnSecondary} message="Make one news Short now? It is published as soon as it is ready (a few minutes).">
                    Make one now
                  </ConfirmButton>
                </form>
              ) : undefined
            }
          >
            Pace
          </CardTitle>
          <dl className="grid gap-4 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-stone-500">Videos a day</dt>
              <dd className="text-2xl font-semibold">
                {perDay} <span className="text-sm font-normal text-stone-500">of up to {NEWS_MAX}</span>
              </dd>
            </div>
            <div>
              <dt className="text-stone-500">Today</dt>
              <dd className="text-2xl font-semibold">
                {today.published} <span className="text-sm font-normal text-stone-500">posts published, {today.scheduled} scheduled</span>
              </dd>
            </div>
            <div>
              <dt className="text-stone-500">Last check</dt>
              <dd>{settings.checkedAt ? formatDateTime(new Date(settings.checkedAt)) : "Not yet"}</dd>
            </div>
          </dl>
          {settings.rampNote && <p className="mt-3 text-sm text-stone-600 dark:text-stone-300">{settings.rampNote}</p>}
          <p className="mt-3 text-xs text-stone-500">
            YouTube&apos;s spam policy removes channels that flood it with similar automated videos, so the pace is earned: it rises by 2 every few days while the median video passes 150 views, halves after any removal, and slows when views stay low.
          </p>
        </Card>
        <Card>
          <CardTitle>Latest posts</CardTitle>
          {recent.length === 0 ? (
            <Empty>No news Shorts yet.</Empty>
          ) : (
            <ul className="divide-y divide-stone-200 text-sm dark:divide-stone-800">
              {recent.map((p) => (
                <li key={p.id} className="flex flex-wrap items-center gap-3 py-2">
                  <StatusBadge status={p.status} />
                  <span className="text-xs text-stone-500">{NETWORK_NAMES[p.channel as keyof typeof NETWORK_NAMES] ?? p.channel}</span>
                  <span className="min-w-0 flex-1 truncate">
                    {p.url ? (
                      <a href={p.url} target="_blank" rel="noreferrer" className="text-teal-700 underline dark:text-teal-400">
                        {p.body.split("\n")[0]}
                      </a>
                    ) : (
                      p.body.split("\n")[0]
                    )}
                  </span>
                  <span className="text-stone-500">{typeof p.metrics?.views === "number" ? `${p.metrics.views} views · ` : ""}{formatDateTime(p.publishedAt ?? p.scheduledAt)}</span>
                  {p.lastError && p.status !== "published" && <span className="w-full text-xs text-red-700 dark:text-red-400">{p.lastError}</span>}
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </>
  );
}
