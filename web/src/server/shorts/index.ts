import fs from "node:fs/promises";
import { and, desc, eq, gte, inArray, isNotNull, like, lt, sql } from "drizzle-orm";
import type { Db } from "@/db";
import { assets, organizations, posts, products, type NewsShortsSettings, type Organization, type Product } from "@/db/schema";
import { focusText } from "../acquisition/research";
import { REMOVED_NOTE } from "../agents/performance";
import { errMessage } from "../agents/util";
import { authorize } from "../autonomy/authorize";
import { recordDecision } from "../autonomy/decisions";
import { channelConnector } from "../connectors/registry";
import { parsePostMedia, postMediaMarker } from "../connectors/media";
import { VIDEO_STYLES, chooseCreative, videoScore, type CreativeHistory, type CreativePlan } from "../media/video-craft";
import { loadBrandKit } from "../creative/kit";
import { fetchGoogleFont } from "../creative/site-brand";
import { assetFilePath, saveAsset } from "../creative/storage";
import { ffmpegAvailable } from "../creative/video";
import { autonomyOf } from "../policy";
import { fetchPublicPage } from "../research/web";
import { collectHeadlines, type Headline } from "./feeds";
import { collectTrends, trafficLabel, type Trend } from "./trends";
import { NEWS_H, NEWS_W } from "./frames";
import { clampPerDay, median, nextPerDay, slotTimes, type RampStats } from "./ramp";
import { OUTRO_S, buildNewsTimeline, renderNewsShort } from "./render";
import type { FootageKeys, ShotJudge, ShotWant } from "./footage";
import { lookAtPictures } from "../media/look";
import { directVideo } from "./director";
import { videoReviewer } from "./review";
import { imageGenKeysOf } from "../creative/backdrop";
import { decryptSecret } from "../crypto";
import { checkScript, isSourceHeadline, pickStories, reviseScript, sourceBlock, writeScript, type NewsScript, type PickedStory } from "./script";
import { AI_NOTE, NEWS_CREDITS_HEADING, NEWS_SOURCES_HEADING, NEWS_TOPIC_PREFIX } from "./topic";
import { NETWORK_NAMES, NEWS_NETWORKS, chosenNetworks, networkCategories, networksFor, newsCaption, wantedCategories, type NewsNetwork } from "./networks";
import { DEFAULT_VOICE, narrate, ttsAvailable } from "./tts";

/**
 * Narrated trending-news Shorts for YouTube. Every hour, for each organisation that switched them on: the ramp sets
 * today's pace (5 a day to start, up to 20 while views are healthy, halved after any removal), the day's slots are
 * spread from morning in Europe to evening in the Americas, and each slot coming up in the next few hours gets one
 * video about a different story: the most widely covered news of the moment (at least two outlets), told in our own
 * words with the outlets named, checked against the sources, read by a free local voice (Kokoro), drawn as bold
 * typographic cards (no news footage) and scheduled. Publishing still passes the social_publishing policy.
 */
export const NEWS_MIN_AUTONOMY = 4;
/** Videos made per organisation per run (each takes a minute or two of CPU). */
export const MAX_PER_RUN = 2;
/** A slot is filled when its time is this close; earlier would make the news stale by the time it airs. */
const LOOKAHEAD_MS = 3 * 3_600_000;
const MIN_LEAD_MS = 10 * 60_000;
/** A news post within this distance of a slot fills it. */
const SLOT_TOLERANCE_MS = 50 * 60_000;
/** Stories covered in this window are not repeated. */
const RECENT_DAYS = 3;
const DAY = 86_400_000;
export { AI_NOTE, NEWS_CREDITS_HEADING };

export const newsSettingsOf = (org: Pick<Organization, "newsShorts">): NewsShortsSettings => (org.newsShorts ?? {}) as NewsShortsSettings;

/** The stock-footage API keys saved in Settings › News Shorts (stored encrypted). */
export function footageKeysOf(settings: NewsShortsSettings): FootageKeys {
  const open = (v?: string) => {
    if (!v) return undefined;
    try {
      return decryptSecret(v) || undefined;
    } catch {
      return undefined;
    }
  };
  const imageGen = imageGenKeysOf(settings);
  return { pexels: open(settings.footage?.pexels), pixabay: open(settings.footage?.pixabay), ...(imageGen ? { imageGen } : {}) };
}

/** A footage judge that asks an AI vision model whether each chosen shot fits its sentence (see media/look.ts). */
export function shotJudge(db: Db, organizationId: number, productId: number, story: string, signal: AbortSignal | undefined, spent: (costMicros: number, notes: string[]) => void): ShotJudge {
  return async (items) => {
    const r = await lookAtPictures(db, { organizationId, productId, agent: "content", story, signal }, items.map(({ shot, want }) => ({ file: shot.file, kind: shot.kind, duration: shot.duration, say: want.say ?? want.scene, query: want.subject?.trim() || want.scene })));
    spent(r.costMicros, r.notes);
    return new Set([...r.rejected].map((k) => items[k]!.index));
  };
}

/** What to show for each spoken sentence: the hook, then each line. */
export function shotWants(script: NewsScript, story: Pick<PickedStory, "topic">): ShotWant[] {
  const first = script.hookScene?.trim() || script.lines[0]?.scene?.trim() || story.topic;
  return [
    { scene: first, ...(script.hookSubject?.trim() ? { subject: script.hookSubject.trim() } : {}), seconds: 0, say: script.hook },
    ...script.lines.map((l) => ({ scene: l.scene?.trim() || l.screen, ...(l.subject?.trim() ? { subject: l.subject.trim() } : {}), seconds: 0, say: l.say })),
  ];
}
const utcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

/** The product row that holds the news posts and videos; created (not autonomous, so no marketing runs for it) on first use. */
export async function ensureNewsProduct(db: Db, org: Organization, settings: NewsShortsSettings, channelName: string): Promise<Product> {
  if (settings.productId) {
    const [p] = await db.select().from(products).where(and(eq(products.id, settings.productId), eq(products.organizationId, org.id)));
    if (p) return p;
  }
  const slug = `news-shorts-${org.id}-${Math.random().toString(36).slice(2, 8)}`;
  const [p] = await db
    .insert(products)
    .values({
      organizationId: org.id,
      slug,
      name: `${channelName} (news Shorts)`.slice(0, 120),
      tagline: "Narrated trending-news Shorts",
      description: "Holds the narrated trending-news Shorts Aura makes for YouTube (Settings › News Shorts). It is not a product; no marketing runs for it.",
      audience: "People worldwide who follow the news",
      audienceZone: "worldwide",
      tone: "clear, neutral, friendly",
      autonomous: false,
    })
    .returning();
  // Bold faces for the cards; the bundled face is used when Google Fonts cannot be reached.
  const [heading, body] = await Promise.all([fetchGoogleFont(org.id, "Montserrat", 800).catch(() => null), fetchGoogleFont(org.id, "Inter", 600).catch(() => null)]);
  const brand = heading || body ? { fonts: { ...(heading ? { heading } : {}), ...(body ? { body } : {}) } } : {};
  const [withBrand] = await db.update(products).set({ brand }).where(eq(products.id, p!.id)).returning();
  await db
    .update(organizations)
    .set({ newsShorts: { ...settings, productId: p!.id } })
    .where(eq(organizations.id, org.id));
  return withBrand ?? p!;
}

/** News video files are removed this long after they were made, once their post is no longer waiting: they live on YouTube. */
export const KEEP_VIDEO_DAYS = 4;

/**
 * Frees disk space: up to 20 news videos per run whose posts are published or failed and which are older than
 * KEEP_VIDEO_DAYS lose their file and are marked archived (20 videos a day would otherwise add about 200 MB a day).
 */
export async function cleanupNewsVideos(db: Db, organizationId: number, productId: number, now: Date): Promise<number> {
  const old = await db
    .select({ id: assets.id, path: assets.path })
    .from(assets)
    .where(and(eq(assets.organizationId, organizationId), eq(assets.productId, productId), eq(assets.kind, "video"), eq(assets.status, "ready"), lt(assets.createdAt, new Date(now.getTime() - KEEP_VIDEO_DAYS * DAY))))
    .limit(20);
  let removed = 0;
  for (const a of old) {
    const [waiting] = await db
      .select({ id: posts.id })
      .from(posts)
      .where(and(eq(posts.organizationId, organizationId), eq(posts.productId, productId), inArray(posts.status, ["draft", "scheduled", "publishing"]), like(posts.body, `%[[video:${a.id}]]%`)))
      .limit(1);
    if (waiting) continue;
    await fs.rm(assetFilePath(organizationId, a.path), { force: true }).catch(() => {});
    await db.update(assets).set({ status: "archived" }).where(and(eq(assets.id, a.id), eq(assets.organizationId, organizationId)));
    removed++;
  }
  return removed;
}

/** Views and removals of the news videos from the last week on every network, for the ramp. */
export async function rampStats(db: Db, organizationId: number, productId: number, now: Date): Promise<RampStats> {
  const rows = await db
    .select({ status: posts.status, metrics: posts.metrics, publishedAt: posts.publishedAt, lastError: posts.lastError, scheduledAt: posts.scheduledAt })
    .from(posts)
    .where(and(eq(posts.organizationId, organizationId), eq(posts.productId, productId), inArray(posts.channel, [...NEWS_NETWORKS]), like(posts.topic, `${NEWS_TOPIC_PREFIX}%`), gte(posts.scheduledAt, new Date(now.getTime() - 8 * DAY))));
  const views: number[] = [];
  let removed = 0;
  for (const r of rows) {
    const at = (r.publishedAt ?? r.scheduledAt)?.getTime() ?? 0;
    if (now.getTime() - at > 7 * DAY) continue;
    if (r.status === "published" && r.lastError === REMOVED_NOTE) removed++;
    // An upload YouTube refused for its rules (not a network error) counts as a removal.
    else if (r.status === "failed" && /(spam|policy|guideline|suspend|terminat|forbidden|uploadLimitExceeded|quota)/i.test(r.lastError ?? "")) removed++;
    const age = now.getTime() - (r.publishedAt?.getTime() ?? now.getTime());
    if (r.status === "published" && r.publishedAt && age >= 2 * DAY && typeof r.metrics?.views === "number") views.push(r.metrics.views);
  }
  return { measured: views.length, medianViews: median(views), removed };
}

/** Article text from up to two direct sources (robots.txt respected), focused on the story's words. */
async function readArticles(story: PickedStory, signal?: AbortSignal): Promise<{ outlet: string; url: string; text: string }[]> {
  const terms = story.topic.split(/\s+/).filter((w) => w.length >= 4).slice(0, 8);
  const out: { outlet: string; url: string; text: string }[] = [];
  const seen = new Set<string>();
  for (const h of story.items) {
    if (out.length >= 2 || h.rankOnly || seen.has(h.outlet)) continue;
    seen.add(h.outlet);
    try {
      const page = await fetchPublicPage(h.url, { signal, maxChars: 15_000 });
      const text = focusText(page.text, terms, 2500);
      if (text.length > 300) out.push({ outlet: h.outlet, url: page.url, text });
    } catch {
      // paywalled, blocked by robots.txt or unreachable: the feed summary still counts
    }
  }
  return out;
}

/** The post text: title, summary, sources with links, the AI note and hashtags. */
export function newsPostText(script: NewsScript, story: PickedStory, credits: string[] = []): string {
  const sources = story.items
    .filter((h) => !h.rankOnly)
    .filter((h, i, a) => a.findIndex((x) => x.outlet === h.outlet) === i)
    .slice(0, 4)
    .map((h) => `- ${h.outlet}: ${h.url}`);
  const tags = ["Shorts", "News", ...script.hashtags].filter((t, i, a) => a.findIndex((x) => x.toLowerCase() === t.toLowerCase()) === i).slice(0, 5);
  const footage = credits.length ? ["", NEWS_CREDITS_HEADING, ...credits.slice(0, 8).map((c) => `- ${c}`)] : [];
  return [script.title, "", script.summary, "", NEWS_SOURCES_HEADING, ...sources, ...footage, "", AI_NOTE, "", tags.map((t) => `#${t}`).join(" ")].join("\n");
}

export type MadeShort = { ok: true; postId: number; postIds?: number[]; channels?: NewsNetwork[]; notes?: string[]; title: string; costMicros: number; creative?: CreativePlan } | { ok: false; why: string; costMicros: number };

/** Days a published video gathers views before its numbers count, and how far back results are read. */
const SETTLE_DAYS = 2;
const RESULT_DAYS = 30;

/**
 * The creative memory: what the last videos used (style, opening, structure) and how each published video's style did
 * (views, likes and comments once it has had a couple of days), so the next choice avoids repeats and leans on results.
 */
export async function creativeHistory(db: Db, organizationId: number, productId: number, now: Date): Promise<CreativeHistory> {
  type Spec = { creative?: { style?: string; opening?: string; structure?: string } };
  const made = await db
    .select({ spec: assets.spec })
    .from(assets)
    .where(and(eq(assets.organizationId, organizationId), eq(assets.productId, productId), eq(assets.kind, "video")))
    .orderBy(desc(assets.createdAt))
    .limit(8);
  const recent = made.map((a) => (a.spec as Spec).creative ?? {}).map((c) => ({ style: c.style, opening: c.opening, structure: c.structure }));
  const published = await db
    .select({ body: posts.body, metrics: posts.metrics })
    .from(posts)
    .where(
      and(
        eq(posts.organizationId, organizationId),
        eq(posts.productId, productId),
        like(posts.topic, `${NEWS_TOPIC_PREFIX}%`),
        eq(posts.status, "published"),
        isNotNull(posts.metrics),
        gte(posts.publishedAt, new Date(now.getTime() - RESULT_DAYS * DAY)),
        lt(posts.publishedAt, new Date(now.getTime() - SETTLE_DAYS * DAY)),
      ),
    )
    .limit(300);
  const ids = [...new Set(published.map((p) => parsePostMedia(p.body).assetId).filter((id): id is number => id !== null))];
  const specs = ids.length ? await db.select({ id: assets.id, spec: assets.spec }).from(assets).where(and(eq(assets.organizationId, organizationId), inArray(assets.id, ids))) : [];
  const styleOf = new Map(specs.map((a) => [a.id, (a.spec as Spec).creative?.style]));
  const results = published.flatMap((p) => {
    const id = parsePostMedia(p.body).assetId;
    const style = id !== null ? styleOf.get(id) : undefined;
    const score = videoScore(p.metrics);
    return style && score !== null ? [{ style, score }] : [];
  });
  return { recent, results };
}


/** Writes, checks, voices, renders and schedules one news Short for one story. */
export async function makeNewsShort(
  db: Db,
  ctx: { org: Organization; product: Product; story: PickedStory; when: Date; voice: string; channelName: string; avoidTitles: string[]; creative?: CreativePlan; signal?: AbortSignal; networks?: NewsNetwork[] },
): Promise<MadeShort> {
  const { org, product, story } = ctx;
  let cost = 0;
  // The creative director's plan: style, opening and story shape for this video.
  let plan = ctx.creative ?? chooseCreative(story.category, { recent: [], results: [] });
  const articles = await readArticles(story, ctx.signal);
  const sources = sourceBlock(story, articles);
  const written = await writeScript(db, {
    organizationId: org.id,
    productId: product.id,
    story,
    sources,
    avoidTitles: ctx.avoidTitles,
    creative: { opening: plan.opening, structure: plan.structure, narration: VIDEO_STYLES[plan.style].narration },
    signal: ctx.signal,
  });
  cost += written.costMicros;
  if (!written.ok) return { ok: false, why: `script: ${written.why}`, costMicros: cost };
  let script = written.script;
  const checkTitle = !isSourceHeadline(script.title, story);
  let check = await checkScript(db, { organizationId: org.id, productId: product.id, script, sources, checkTitle, signal: ctx.signal });
  cost += check.costMicros;
  if (!check.ok && !check.unavailable) {
    // One repair: the writer fixes only the flagged statements, then the check reads it again.
    const fixed = await reviseScript(db, { organizationId: org.id, productId: product.id, script, problems: check.problems, sources, signal: ctx.signal });
    cost += fixed.costMicros;
    if (fixed.ok) {
      script = fixed.script;
      check = await checkScript(db, { organizationId: org.id, productId: product.id, script, sources, checkTitle, signal: ctx.signal });
      cost += check.costMicros;
    }
  }
  if (!check.ok) return { ok: false, why: `fact check: ${check.problems.slice(0, 2).join("; ")}`, costMicros: cost };

  // A somber story is always made calm: no flashes, hits or whooshes, gentler music and pace.
  if (script.tone === "somber" && plan.style !== "calm") plan = { ...plan, style: "calm", why: "somber story: calm style" };
  const style = VIDEO_STYLES[plan.style];
  let narration;
  try {
    narration = await narrate([script.hook, ...script.lines.map((l) => l.say)], ctx.voice, style.speed);
  } catch (e) {
    return { ok: false, why: `voice: ${errMessage(e).slice(0, 200)}`, costMicros: cost };
  }
  const totalS = narration.durationS + OUTRO_S;
  const lookNotes: string[] = [];
  // The AI director plans each sentence: camera move, cut, pace, and up to two animated explainer graphics.
  const directed = await directVideo(db, { organizationId: org.id, productId: product.id, script, category: story.category, style, sources, signal: ctx.signal });
  cost += directed.costMicros;
  const review = videoReviewer(db, { organizationId: org.id, productId: product.id, story: `${script.title}. ${script.summary}`, signal: ctx.signal });
  const reviewCost = { micros: 0 };
  const reviewing: typeof review = async (frames, round) => {
    const r = await review(frames, round);
    reviewCost.micros += r.costMicros;
    return r;
  };
  const timeline = buildNewsTimeline(script, narration.segments, totalS, { pop: style.pop });
  const kit = await loadBrandKit(db, product);
  const dateLabel = ctx.when.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  const outlets = [...new Set(story.items.map((h) => h.outlet))];
  const rendered = await renderNewsShort(org.id, timeline, { category: story.category, channelName: ctx.channelName, dateLabel, outlets, kit }, narration.wav, totalS, 300_000, {
    wants: shotWants(script, story),
    segments: narration.segments,
    keys: footageKeysOf(newsSettingsOf(org)),
    signal: ctx.signal,
    // Every clip and photo is looked at next to its sentence before it is used; misfits are swapped or left out.
    plan: {
      judge: shotJudge(db, org.id, product.id, `${script.title}. ${script.summary}`, ctx.signal, (c, notes) => { cost += c; lookNotes.push(...notes); }),
    },
    ...(directed.direction ? { direction: directed.direction } : {}),
    // The finished video is watched by the AI reviewer; weak shots are redone once, a very weak video is not published.
    review: reviewing,
  }, style);
  cost += reviewCost.micros;
  if (!rendered.ok) return { ok: false, why: rendered.error, costMicros: cost };

  const { asset } = await saveAsset(db, {
    organizationId: org.id,
    productId: product.id,
    kind: "video",
    title: `News Short · ${script.title}`,
    ext: "mp4",
    bytes: rendered.bytes,
    width: NEWS_W,
    height: NEWS_H,
    durationMs: rendered.durationMs,
    spec: {
      template: "news_short",
      format: "9:16",
      topic: story.topic,
      category: story.category,
      outlets,
      ...(story.trend ? { trend: story.trend } : {}),
      sources: story.items.filter((h) => !h.rankOnly).map((h) => ({ outlet: h.outlet, url: h.url, title: h.title })),
      script,
      voice: ctx.voice,
      generator: rendered.shots ? "kokoro+ffmpeg+footage" : "kokoro+ffmpeg",
      footage: rendered.credits ?? [],
      ...(rendered.note ? { footageNote: rendered.note } : {}),
      ...(lookNotes.length ? { pictureCheck: lookNotes.slice(0, 12) } : {}),
      ...(rendered.aiStill ? { aiGenerated: true } : {}),
      creative: plan,
      ...(directed.direction ? { direction: directed.direction } : {}),
      ...(directed.notes.length ? { directionNotes: directed.notes } : {}),
      ...(rendered.graphics ? { graphics: rendered.graphics } : {}),
      ...(rendered.review ? { review: rendered.review } : {}),
      ...(rendered.qa ? { qa: rendered.qa } : {}),
      silent: false,
    },
  });
  // One post per network that wants this story's category, each with a caption that fits it.
  const credits = rendered.credits ?? [];
  const parts = {
    title: script.title,
    summary: script.summary,
    sources: story.items.filter((h) => !h.rankOnly).map((h) => ({ outlet: h.outlet, url: h.url })),
    credits,
    hashtags: script.hashtags,
  };
  const networks: NewsNetwork[] = ctx.networks?.length ? ctx.networks : ["youtube"];
  const postIds: number[] = [];
  const channels: NewsNetwork[] = [];
  const notes: string[] = [];
  for (const channel of networks) {
    const text = channel === "youtube" ? newsPostText(script, story, credits) : newsCaption(channel, parts);
    if (!text) {
      notes.push(`${NETWORK_NAMES[channel]}: the sources and picture credits do not fit in one post there`);
      continue;
    }
    const [row] = await db
      .insert(posts)
      .values({ organizationId: org.id, productId: product.id, channel, body: `${text}\n\n${postMediaMarker("video", asset.id)}`, source: "ai", angle: "news", topic: `${NEWS_TOPIC_PREFIX}${story.topic}`.slice(0, 300), status: "scheduled", scheduledAt: ctx.when })
      .returning({ id: posts.id });
    postIds.push(row!.id);
    channels.push(channel);
  }
  if (!postIds.length) return { ok: false, why: notes.join("; ") || "no network to post it on", costMicros: cost };
  return { ok: true, postId: postIds[0]!, postIds, channels, notes, creative: plan, title: story.trend ? `${script.title} (Google Trends: “${story.trend.term}”, ${trafficLabel(story.trend.traffic) || "rising"} searches)` : script.title, costMicros: cost };
}

export type NewsRun = { orgs: number; created: number; skipped: string[]; costMicros: number; ramp: string[] };

/** Recurring job "news.shorts" (hourly). */
export async function newsShorts(db: Db, now = new Date(), opts: { organizationId?: number; signal?: AbortSignal; headlines?: Headline[]; trends?: Trend[]; force?: boolean } = {}): Promise<NewsRun> {
  const run: NewsRun = { orgs: 0, created: 0, skipped: [], costMicros: 0, ramp: [] };
  const orgs = await db
    .select()
    .from(organizations)
    .where(and(eq(organizations.paused, false), eq(organizations.emergencyStop, false), sql`(${organizations.newsShorts} ->> 'enabled') = 'true'`, opts.organizationId != null ? eq(organizations.id, opts.organizationId) : undefined));
  if (!orgs.length) return run;
  if (!(await ffmpegAvailable()) || !(await ttsAvailable())) {
    run.skipped.push("This server cannot make news Shorts (FFmpeg or the Kokoro voice is missing); use the Docker worker image.");
    return run;
  }
  let headlines: Headline[] | null = opts.headlines ?? null;
  let trends: Trend[] | null = opts.trends ?? null;

  for (const orgRow of orgs) {
    let org = orgRow;
    if (autonomyOf(org) < NEWS_MIN_AUTONOMY) continue;
    const auth = await authorize(db, org, "social_publishing", { now });
    if (auth.decision === "deny") continue;
    let settings = newsSettingsOf(org);
    // The networks the admin chose categories for, and which of them have a working connection.
    const cats = networkCategories(settings);
    const chosen = chosenNetworks(cats);
    const conns = new Map<NewsNetwork, Awaited<ReturnType<typeof channelConnector>>>();
    for (const n of chosen) {
      const c = await channelConnector(db, org.id, n, settings.productId ?? null).catch(() => null);
      if (c) conns.set(n, c);
    }
    const live = chosen.filter((n) => conns.has(n));
    if (!live.length) {
      run.skipped.push(
        chosen.length
          ? `${org.name}: no working ${chosen.map((n) => NETWORK_NAMES[n].replace(/ (Shorts|Reels)$/, "")).join(" or ")} connection for News Shorts`
          : `${org.name}: no network has any News Shorts category chosen (Settings › News Shorts)`,
      );
      continue;
    }
    const categories = wantedCategories(cats, live);
    run.orgs++;
    const connector = conns.get("youtube") ?? conns.get(live[0]!)!;
    const channelName = (settings.channelName || connector.accountLabel.replace(/^Channel\s+[“"]?|[”"]$/g, "") || org.name).trim().slice(0, 40);
    const product = await ensureNewsProduct(db, org, settings, channelName);
    if (settings.productId !== product.id) {
      settings = { ...settings, productId: product.id };
      org = { ...org, newsShorts: settings };
    }

    await cleanupNewsVideos(db, org.id, product.id, now).catch(() => 0);

    // The ramp looks at the numbers once a day.
    let perDay = clampPerDay(settings.perDay);
    const checked = settings.checkedAt ? Date.parse(settings.checkedAt) : 0;
    if (now.getTime() - checked > 20 * 3_600_000) {
      const stats = await rampStats(db, org.id, product.id, now);
      const d = nextPerDay(perDay, stats, settings.rampAt ? new Date(settings.rampAt) : null, now);
      settings = { ...settings, perDay: d.perDay, checkedAt: now.toISOString(), rampNote: d.note, ...(d.changed ? { rampAt: now.toISOString() } : {}) };
      await db.update(organizations).set({ newsShorts: settings }).where(eq(organizations.id, org.id));
      run.ramp.push(`${org.name}: ${d.note}`);
      if (d.changed) {
        await recordDecision(db, {
          organizationId: org.id,
          productId: product.id,
          actor: "social_media",
          category: "social_publishing",
          action: "news_shorts.pace",
          rationale: d.note,
          inputs: { from: perDay, to: d.perDay, ...stats },
          policyDecision: auth.decision,
          outcome: "done",
        });
      }
      perDay = d.perDay;
    }

    // Today's open slots in the next few hours.
    const dayStart = utcDay(now);
    const newsRows = await db
      .select({ at: posts.scheduledAt, title: posts.body, topic: posts.topic })
      .from(posts)
      .where(and(eq(posts.organizationId, org.id), eq(posts.productId, product.id), like(posts.topic, `${NEWS_TOPIC_PREFIX}%`), isNotNull(posts.scheduledAt), gte(posts.scheduledAt, new Date(now.getTime() - RECENT_DAYS * DAY))))
      .orderBy(desc(posts.scheduledAt));
    // One video is posted to several networks at the same time: count it once.
    const existing = newsRows.filter((e, i, a) => a.findIndex((x) => x.topic === e.topic && x.at?.getTime() === e.at?.getTime()) === i);
    const open = slotTimes(dayStart, perDay).filter((t) => t.getTime() >= now.getTime() + MIN_LEAD_MS && t.getTime() <= now.getTime() + LOOKAHEAD_MS && !existing.some((e) => e.at && Math.abs(e.at.getTime() - t.getTime()) < SLOT_TOLERANCE_MS));
    const todayCount = existing.filter((e) => e.at && e.at >= dayStart && e.at < new Date(dayStart.getTime() + DAY)).length;
    // "Make one now": one video, published as soon as it is ready (so it can be watched straight away).
    const slots = opts.force ? [now] : open.slice(0, Math.max(0, Math.min(MAX_PER_RUN, perDay - todayCount)));
    if (!slots.length) continue;

    headlines ??= await collectHeadlines({ signal: opts.signal, now }).catch(() => []);
    if (headlines.length < 10) {
      run.skipped.push(`${org.name}: the news feeds could not be read`);
      continue;
    }
    const recentTopics = existing.map((e) => e.topic.slice(NEWS_TOPIC_PREFIX.length)).slice(0, 40);
    // What people are searching for right now; empty when Google Trends cannot be reached (then coverage decides).
    trends ??= await collectTrends({ signal: opts.signal }).catch(() => []);
    const picked = await pickStories(db, { organizationId: org.id, productId: product.id, headlines, trends, recentTopics, want: slots.length, categories, signal: opts.signal });
    run.costMicros += picked.costMicros;
    if (picked.note && picked.stories.length) run.skipped.push(`${org.name}: ${picked.note}`);
    if (!picked.stories.length) {
      run.skipped.push(`${org.name}: no suitable story${picked.note ? ` (${picked.note})` : ""}`);
      if (picked.note && /budget|stop|not configured/i.test(picked.note)) continue;
      continue;
    }
    const avoidTitles = existing.map((e) => e.title.split("\n")[0]!).slice(0, 12);
    const queue = [...picked.stories];
    const history = await creativeHistory(db, org.id, product.id, now);
    const made: string[] = [];
    const placed: string[] = [];
    const notes: string[] = [];
    for (const when of slots) {
      // Up to three stories per slot: one failing its fact check does not leave the slot empty.
      for (let attempt = 0; attempt < 3 && queue.length; attempt++) {
        const story = queue.shift()!;
        const r = await makeNewsShort(db, { org, product, story, when, voice: settings.voice || DEFAULT_VOICE, channelName, avoidTitles: [...avoidTitles, ...made], creative: chooseCreative(story.category, history), networks: networksFor(story.category, cats, live), signal: opts.signal }).catch(
          (e: unknown): MadeShort => ({ ok: false, why: errMessage(e).slice(0, 200), costMicros: 0 }),
        );
        run.costMicros += r.costMicros;
        if (r.ok) {
          made.push(r.title);
          placed.push(`“${r.title}” → ${(r.channels ?? ["youtube"]).map((c) => NETWORK_NAMES[c]).join(", ")}`);
          notes.push(...(r.notes ?? []));
          if (r.creative) history.recent.unshift({ style: r.creative.style, opening: r.creative.opening, structure: r.creative.structure });
          run.created++;
          break;
        }
        notes.push(`${story.topic.slice(0, 60)}: ${r.why}`);
        if (/budget|stop|not configured|voice:/i.test(r.why)) break;
      }
    }
    run.skipped.push(...notes.map((n) => `${org.name}: ${n}`));
    await recordDecision(db, {
      organizationId: org.id,
      productId: product.id,
      actor: "social_media",
      category: "social_publishing",
      action: "news_shorts.scheduled",
      rationale: `News Shorts: made ${made.length} of ${slots.length} video(s) for the next slots (pace ${perDay} a day).${placed.length ? ` ${placed.join("; ")}.` : ""}${notes.length ? ` Skipped: ${notes.slice(0, 3).join("; ")}.` : ""} Publishing still follows the social_publishing policy (${auth.decision}).`,
      inputs: { created: made.length, slots: slots.map((s) => s.toISOString()), perDay, networks: live, categories, skipped: notes.slice(0, 6) },
      policyDecision: auth.decision,
      outcome: made.length ? "done" : "skipped",
    });
  }
  return run;
}
