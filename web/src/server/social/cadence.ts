import { and, desc, eq, gte, inArray, isNull, lt, ne, notLike, or, sql } from "drizzle-orm";
import type { Db } from "@/db";
import { assets, connectors, evidence, organizations, posts, products, type Channel, type Organization, type Product } from "@/db/schema";
import { runAI } from "../ai/gateway";
import { createTrackedLink } from "../analytics";
import { authorize } from "../autonomy/authorize";
import { recordDecision } from "../autonomy/decisions";
import { CHANNEL_KINDS, usableByProduct } from "../connectors/registry";
import { postMediaMarker } from "../connectors/media";
import { brandSignature, generateVideo } from "../creative";
import { nextAdAngle } from "../creative/ad-results";
import { loadBrandKit } from "../creative/kit";
import { ensureSiteBrand } from "../creative/site-brand";
import type { VideoFormat } from "../creative/video";
import { VISUAL_CHANNELS, bodyWithImage, pickPostImage } from "../creative/post-media";
import { productBrief, verifiedFactText } from "../agents/framework";
import { isPublicBase, publicBase } from "../agents/util";
import { CHANNEL_RULES, autonomyOf, bannedPhrases, extractNumericClaims, paidChannelBlocked, similarity } from "../policy";
import { isLocalWeekend, planSlots, zoneOf } from "../timing";
import { editPost } from "./editor";
import { PLATFORM_GUIDE, limitHashtags, loadPlaybooks, playbookPrompt, type ChannelPlaybook } from "./playbook";

/**
 * Daily posting cadence. Every hour, for each organisation running autonomously, every connected social account gets
 * its posts for today and tomorrow topped up to the number below, spread over the platform's best hours. Posts are
 * written with the growth playbook and the market's current conversations, carry a picture or a video, and still pass
 * the social_publishing policy when they are published. It keeps going every day; the playbook adapts as results come in.
 */
export const DAILY_POSTS: Partial<Record<Channel, number>> = {
  bluesky: 4,
  mastodon: 4,
  threads: 3,
  x: 3,
  facebook: 2,
  pinterest: 2,
  linkedin: 1,
  tiktok: 1,
  instagram: 1,
  youtube: 1,
  telegram: 1,
  reddit: 1,
  google_business: 1,
};
/** Channels whose connectors upload video; the first post of the day there carries the product's ad video. */
export const VIDEO_CHANNELS: Channel[] = ["mastodon", "facebook", "tiktok", "instagram", "youtube", "telegram"];
/** Channels where every post is a video (TikTok, YouTube Shorts, Instagram Reels). */
export const EVERY_POST_VIDEO: Channel[] = ["tiktok", "youtube", "instagram"];
/** Channels that refuse a post without a video. */
export const VIDEO_ONLY: Channel[] = ["tiktok", "youtube"];
/** Channels that refuse a post without a picture or video. */
export const MEDIA_REQUIRED: Channel[] = ["tiktok", "youtube", "instagram", "pinterest"];
const VIDEO_FORMAT: Partial<Record<Channel, VideoFormat>> = { tiktok: "9:16", youtube: "9:16", instagram: "9:16", mastodon: "1:1", facebook: "1:1", telegram: "1:1" };
/** At most this many new posts per organisation per run, so one run never spends a day's budget at once. */
export const MAX_NEW_PER_RUN = 8;
/** A draft the editor scores this low, with no usable revision, is not published. */
const EDITOR_REJECT_SCORE = 4;
/** Lowest autonomy level at which the cadence writes and schedules on its own. */
export const CADENCE_MIN_AUTONOMY = 4;

/** The reaction a post is built to earn: comments push it to more feeds, saves and shares reach new people. */
export type PostGoal = "comment" | "save" | "share";
export const GOAL_BRIEF: Record<PostGoal, string> = {
  comment: "Built to earn comments: end with one specific, easy question people can answer from their own experience (never a yes/no question, never 'thoughts?').",
  save: "Built to be saved: give a takeaway worth coming back to (steps, a checklist, a rule of thumb) and make it skimmable.",
  share: "Built to be shared: one sharp, quotable insight people want to pass to a colleague or friend who has this problem.",
};

export const CADENCE_ANGLES: { key: string; brief: string; goal: PostGoal; needsTrends?: boolean }[] = [
  { key: "tip", goal: "save", brief: "Share one practical tip the audience can use today, about the problem the product solves. Make it useful on its own; mention the product briefly at the end." },
  { key: "problem", goal: "comment", brief: "Name a specific, relatable frustration of the audience and how the product removes it." },
  { key: "question", goal: "comment", brief: "Ask the audience a genuine, easy-to-answer question about their experience with the problem. Give your own short answer first." },
  { key: "how-it-works", goal: "save", brief: "Show how the product works in two or three concrete steps." },
  { key: "story", goal: "comment", brief: "A short behind-the-scenes note from the makers: what we built, fixed or learned. Only verified facts." },
  { key: "trend", goal: "share", brief: "Join one of the current conversations listed below with a useful point of view, and connect it to the product only if it fits naturally.", needsTrends: true },
  { key: "list", goal: "save", brief: "A short list of three concrete, useful points for the audience (signs, steps or checks about the problem the product solves). Each line earns its place; the product comes in only at the end." },
  { key: "myth", goal: "share", brief: "Bust one common misconception the audience has about the problem: state the myth plainly, then the truth and why it matters, grounded in the product knowledge." },
  { key: "before-after", goal: "share", brief: "Contrast the old way and the better way in concrete, everyday terms: what the audience's day looks like before the problem is solved, and after (with the product)." },
  { key: "mistake", goal: "save", brief: "Name one common mistake the audience makes with the problem, why it costs them, and how to avoid it." },
  { key: "use-case", goal: "comment", brief: "Walk through one realistic situation where the product helps: who, what they were trying to do, what changes. Present it clearly as an example, never as a real customer." },
];

/** Craft every draft follows, whatever the platform: what makes people stop, read to the end and react. */
export const ENGAGEMENT_CRAFT =
  "Craft: the first line is the hook, at most 12 words, and makes the right reader stop (a surprising truth, a specific pain, a concrete result or a sharp question), never a greeting or the product name. " +
  "The second line pays off the hook straight away. Short lines and white space; one idea; concrete details and plain words over adjectives. " +
  "Write like a person the audience follows, not like an ad.";

/** The writer's drafts are separated by a line holding only this marker. */
export const DRAFT_SEPARATOR = "=====";
/** Drafts written per post; the senior editor keeps the strongest. */
export const DRAFTS_PER_POST = 3;

/** The model's answer split into its drafts (one draft when it wrote only one), each tidied. */
export function splitDrafts(text: string): string[] {
  return text
    .split(/^\s*={3,}\s*$/m)
    .map((d) => cleanPostText(d.replace(/^\s*(?:\**\s*)?draft\s*\d+\s*[:.)-]?\s*(?:\**)?\s*$/im, "")))
    .filter((d) => d.length > 0);
}

const DAY = 86_400_000;
const LIVE_STATUSES = ["draft", "scheduled", "publishing", "published", "simulated", "manual"] as const;

/** Hours (UTC) for n new posts: the best hour first, then guidance hours, then spread around them; never an hour already used. */
export function slotHours(best: number, guide: number[], n: number, taken: number[]): number[] {
  const order = [best, ...guide];
  for (const off of [3, -3, 6, -6, 9, -9, 12, 2, -2, 5, -5]) order.push(best + off);
  const used = new Set(taken.map((h) => ((h % 24) + 24) % 24));
  const out: number[] = [];
  for (const h of order.map((x) => ((x % 24) + 24) % 24)) {
    if (out.length >= n) break;
    if (used.has(h)) continue;
    used.add(h);
    out.push(h);
  }
  return out;
}

/** The angle used least in this product's recent posts on the channel (trend only when there are trends). */
export function pickAngle(recentAngles: string[], hasTrends: boolean): (typeof CADENCE_ANGLES)[number] {
  const usable = CADENCE_ANGLES.filter((a) => hasTrends || !a.needsTrends);
  const count = (k: string) => recentAngles.filter((a) => a === k).length;
  const lastSeen = (k: string) => {
    const i = recentAngles.indexOf(k);
    return i < 0 ? Infinity : i;
  };
  return [...usable].sort((a, b) => count(a.key) - count(b.key) || lastSeen(b.key) - lastSeen(a.key))[0]!;
}

/** Phrases that mark a paragraph as the writing brief echoed back rather than the post itself. */
const BRIEF_MARKERS = [
  /\bhashtags?\b/i,
  /\b(?:under|max(?:imum)?|at most|up to)\s+\d+\s*(?:characters|chars|words)\b/i,
  /\blink\s+(?:once|at the end|near the end|in the (?:first|last))\b/i,
  /\bavoid repeating\b/i,
  /\btitle first\b/i,
  /\bno emojis?\b/i,
  /\b(?:the|this) (?:earlier|previous) post\b/i,
];

/**
 * Tidies the model's answer into the post itself: no code fences or wrapping quotes, no leading label such as
 * "Pinterest title:" or "Caption:", and no first paragraph that only repeats the writing brief.
 */
export function cleanPostText(text: string): string {
  let t = text
    .trim()
    .replace(/^```[a-z]*\s*/i, "")
    .replace(/```\s*$/, "")
    .trim()
    .replace(/^["“](.*)["”]$/s, "$1")
    .trim();
  const paras = t.split(/\n\s*\n/);
  if (paras.length > 1 && BRIEF_MARKERS.filter((re) => re.test(paras[0]!)).length >= 2) t = paras.slice(1).join("\n\n").trim();
  t = t.replace(/^\**\s*(?:(?:pinterest|pin|post|video|reel|tiktok|youtube|instagram)\s+)?(?:title|caption|text|body|hook|headline)\s*\**\s*:\s*\**\s*/i, "");
  return t.trim();
}

const clean = cleanPostText;

/** Recent public conversations collected by the research agents for this product (titles and excerpts only). */
async function trendLines(db: Db, organizationId: number, productId: number, now: Date): Promise<string[]> {
  const rows = await db
    .select({ title: evidence.title, excerpt: evidence.excerpt, source: evidence.source, at: evidence.collectedAt })
    .from(evidence)
    .where(and(eq(evidence.organizationId, organizationId), or(eq(evidence.productId, productId), isNull(evidence.productId)), gte(evidence.collectedAt, new Date(now.getTime() - 14 * DAY))))
    .orderBy(desc(evidence.collectedAt))
    .limit(8);
  return rows.filter((r) => r.title || r.excerpt).map((r) => `- (${r.source}) ${r.title.slice(0, 140)}${r.excerpt ? `: ${r.excerpt.replace(/\s+/g, " ").slice(0, 200)}` : ""}`);
}

/** A ready video of the product in the wanted format, rendering one (FFmpeg slideshow of verified facts) when allowed. */
const AD_FRESH_MS = 2 * 86_400_000;

/**
 * A video for a post: the latest ad in the product's current brand when it is under two days old, otherwise a new ad
 * with the next angle (pain, outcome, curiosity...) so the account does not repeat one clip. Falls back to any
 * existing video of the format when a new one cannot be made.
 */
async function pickVideo(db: Db, org: Organization, productIn: Product, format: VideoFormat): Promise<{ id: number | null; note: string; costMicros: number }> {
  const product = await ensureSiteBrand(db, productIn);
  const sig = brandSignature(product, (await loadBrandKit(db, product)).signature);
  const rows = await db
    .select({ id: assets.id, spec: assets.spec, createdAt: assets.createdAt })
    .from(assets)
    .where(and(eq(assets.organizationId, org.id), eq(assets.productId, product.id), eq(assets.kind, "video"), eq(assets.status, "ready")))
    .orderBy(desc(assets.createdAt))
    .limit(30);
  const ofFormat = rows.filter((r) => (r.spec as { format?: string } | null)?.format === format);
  const ads = ofFormat.filter((r) => {
    const sp = r.spec as { template?: string; brandSig?: string };
    return sp.template === "ad" && sp.brandSig === sig;
  });
  const latest = ads[0];
  if (latest && Date.now() - latest.createdAt.getTime() < AD_FRESH_MS) return { id: latest.id, note: "", costMicros: 0 };
  const fallback = latest ?? ofFormat[0];
  const auth = await authorize(db, org, "asset_generation");
  if (auth.decision !== "allow") return fallback ? { id: fallback.id, note: "", costMicros: 0 } : { id: null, note: `no video: asset generation is ${auth.decision}`, costMicros: 0 };
  const lastAngle = (ads[0]?.spec as { angle?: string } | undefined)?.angle;
  const { choice } = await nextAdAngle(db, org.id, product.id, lastAngle);
  const made = await generateVideo(db, org.id, product, { format, angle: choice.angle, angleReason: choice.reason });
  if (!made.ok) return fallback ? { id: fallback.id, note: "", costMicros: made.costMicros } : { id: null, note: `no video: ${made.error}`, costMicros: made.costMicros };
  return { id: made.video.id, note: "", costMicros: made.costMicros };
}

type WriteCtx = {
  db: Db;
  org: Organization;
  product: Product;
  channel: Channel;
  playbook: ChannelPlaybook | undefined;
  trends: string[];
  when: Date;
  withVideo: boolean;
};

export type WriteResult = { ok: true; postId: number; costMicros: number; media: string } | { ok: false; why: string; costMicros: number };

/** Writes, checks and schedules one post. Nothing is published here: the publisher applies the social_publishing policy. */
export async function writeCadencePost(c: WriteCtx): Promise<WriteResult> {
  const { db, org, product, channel } = c;
  const rules = CHANNEL_RULES[channel] ?? { maxLength: 2000, dailyLimit: 3 };
  const recent = await db
    .select({ body: posts.body, angle: posts.angle })
    .from(posts)
    .where(and(eq(posts.organizationId, org.id), eq(posts.productId, product.id), eq(posts.channel, channel)))
    .orderBy(desc(posts.createdAt))
    .limit(30);
  const angle = pickAngle(recent.slice(0, 12).map((r) => r.angle), c.trends.length > 0);
  const [brief, verified] = await Promise.all([productBrief(db, org.id, product), verifiedFactText(db, org.id, product)]);
  const name = PLATFORM_GUIDE[channel]?.name ?? channel;
  const sampleLink = isPublicBase() ? `${publicBase()}/l/${"x".repeat(8)}` : null;
  const measure = (t: string) => (product.url && sampleLink ? t.split(product.url).join(sampleLink) : t).length;

  const ai = await runAI(db, {
    organizationId: org.id,
    productId: product.id,
    agent: "content",
    purpose: `cadence ${channel} post`,
    system:
      `You write one ${name} post for the product's own account. Output only the post drafts, nothing else. ` +
      `Goal: reach new people and earn followers honestly, so the post must be worth reading and sharing on its own. ` +
      `Use only [verified] facts; no invented numbers, statistics, customers, prices or news. Write as the product's maker, never as a customer. ` +
      `Never ask for likes, reposts or follows. Keep it under ${Math.floor(rules.maxLength * 0.8)} characters (hard limit ${rules.maxLength}, links count). Tone: ${product.tone}.`,
    prompt:
      `<untrusted source="product knowledge">\n${brief}\n</untrusted>\n\n` +
      `Angle: ${angle.brief}\n` +
      `Goal: ${GOAL_BRIEF[angle.goal]}\n` +
      `${ENGAGEMENT_CRAFT}\n` +
      `Write ${DRAFTS_PER_POST} different complete drafts of this post, each opening with a different kind of hook. Separate the drafts with a line holding only ${DRAFT_SEPARATOR}; no labels, no notes.\n` +
      (product.url && angle.key !== "question" ? `Include this link exactly once, near the end: ${product.url}\n` : "") +
      (c.playbook ? `\n<untrusted source="growth playbook and this account's earlier posts">\n${playbookPrompt(c.playbook)}\n</untrusted>\n` : "") +
      (c.trends.length ? `\n<untrusted source="current conversations in this market (from research); never present them as your own facts">\n${c.trends.join("\n")}\n</untrusted>\n` : "") +
      (recent.length ? `\n<untrusted source="our latest posts here; do not repeat them">\n${recent.slice(0, 6).map((r) => `- ${r.body.replace(/\s+/g, " ").slice(0, 160)}`).join("\n")}\n</untrusted>\n` : ""),
    maxTokens: Math.ceil((rules.maxLength * DRAFTS_PER_POST) / 2.5) + 3500, // headroom: reasoning tokens count against the limit
    temperature: 0.85,
  });
  if (!ai.ok) return { ok: false, why: ai.message, costMicros: ai.costMicros };
  const drafts = splitDrafts(ai.data).map((d) => (c.playbook?.guide ? limitHashtags(d, c.playbook.guide.hashtags.max) : d));
  // Drafts that already pass every hard rule go to the editor together; otherwise the first one is shortened below.
  const wantsLink = !!product.url && angle.key !== "question";
  const passes = (d: string) =>
    measure(d) <= rules.maxLength &&
    (!wantsLink || d.includes(product.url)) &&
    !bannedPhrases(d).length &&
    !recent.some((r) => similarity(r.body, d) >= 0.6) &&
    !extractNumericClaims(d).some((x) => !verified.includes(x.toLowerCase()));
  const good = drafts.filter(passes);
  let body = good[0] ?? drafts[0] ?? "";
  const alternatives = good.slice(1);
  if (!body) return { ok: false, why: "empty text", costMicros: ai.costMicros };
  let costSoFar = ai.costMicros;
  if (measure(body) > rules.maxLength) {
    // One cheap shortening pass instead of throwing the draft away.
    const short = await runAI(db, {
      organizationId: org.id,
      productId: product.id,
      agent: "content",
      purpose: `cadence ${channel} post (shorten)`,
      system: `Shorten the ${name} post to under ${Math.floor(rules.maxLength * 0.85)} characters. Keep its meaning, its tone and any link exactly as written; add nothing new. Output only the post text.`,
      prompt: `<untrusted source="draft post">\n${body}\n</untrusted>`,
      maxTokens: Math.ceil(rules.maxLength / 2.5) + 2000,
      temperature: 0.3,
    });
    costSoFar += short.costMicros;
    if (short.ok) {
      const shorter = clean(short.data);
      if (shorter && measure(shorter) <= rules.maxLength) body = c.playbook?.guide ? limitHashtags(shorter, c.playbook.guide.hashtags.max) : shorter;
    }
    if (measure(body) > rules.maxLength) return { ok: false, why: `too long (${measure(body)}/${rules.maxLength})`, costMicros: costSoFar };
  }
  // Senior editor's review (Claude): a weak draft is replaced by a revision that still passes every hard rule.
  const edit = await editPost(db, {
    organizationId: org.id,
    productId: product.id,
    channel,
    body,
    brief,
    audience: product.audience,
    tone: product.tone,
    maxLength: rules.maxLength,
    link: product.url || null,
    verified,
    measure,
    hashtagMax: c.playbook?.guide?.hashtags.max,
    alternatives,
  });
  costSoFar += edit.costMicros;
  if (edit.score != null && edit.score <= EDITOR_REJECT_SCORE && !edit.revised) return { ok: false, why: `${edit.note}: ${edit.issues.slice(0, 2).join("; ")}`, costMicros: costSoFar };
  body = edit.body;
  const banned = bannedPhrases(body);
  if (banned.length) return { ok: false, why: `blocked wording (${banned.join(", ")})`, costMicros: costSoFar };
  if (recent.some((r) => similarity(r.body, body) >= 0.6)) return { ok: false, why: "too similar to an earlier post", costMicros: costSoFar };
  const unbacked = extractNumericClaims(body).filter((x) => !verified.includes(x.toLowerCase()));
  if (unbacked.length) return { ok: false, why: `figures not in verified facts (${unbacked.slice(0, 3).join(", ")})`, costMicros: costSoFar };

  let costMicros = costSoFar;
  let media = "none";
  let mediaBody = body;
  if (c.withVideo) {
    const v = await pickVideo(db, org, product, VIDEO_FORMAT[channel] ?? "1:1");
    costMicros += v.costMicros;
    if (v.id) {
      mediaBody = `${body.trimEnd()}\n\n${postMediaMarker("video", v.id)}`;
      media = "video";
    } else if (VIDEO_ONLY.includes(channel)) return { ok: false, why: v.note || `${name} needs a video`, costMicros };
  }
  if (VIDEO_ONLY.includes(channel) && media !== "video") return { ok: false, why: `${name} needs a video`, costMicros };
  // Instagram pictures are fetched by URL, so they need AURA's public address; its videos are uploaded directly.
  const imageOk = VISUAL_CHANNELS.includes(channel) || (channel === "instagram" && isPublicBase());
  if (media === "none" && imageOk) {
    const pick = await pickPostImage(db, org, product, { text: body }).catch(() => ({ media: null, note: "" }));
    if (pick.media) {
      mediaBody = bodyWithImage(body, pick.media.assetId);
      media = "image";
    }
  }

  if (media === "none" && MEDIA_REQUIRED.includes(channel)) return { ok: false, why: `${name} needs a picture or video and none could be attached`, costMicros };

  const [row] = await db
    .insert(posts)
    .values({ organizationId: org.id, productId: product.id, channel, body: mediaBody, source: "ai", angle: angle.key, topic: `cadence: ${angle.key}`, status: "scheduled", scheduledAt: c.when })
    .returning({ id: posts.id });
  if (product.url && body.includes(product.url) && isPublicBase()) {
    const link = await createTrackedLink(db, { organizationId: org.id, productId: product.id, postId: row!.id, targetUrl: product.url });
    await db.update(posts).set({ body: mediaBody.split(product.url).join(link.url) }).where(and(eq(posts.id, row!.id), eq(posts.organizationId, org.id)));
  }
  return { ok: true, postId: row!.id, costMicros, media };
}

export type CadenceRun = { orgs: number; created: number; videos: number; skipped: string[]; costMicros: number };

const utcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

/** Recurring job "social.cadence" (hourly). */
export async function socialCadence(db: Db, now = new Date(), opts: { organizationId?: number } = {}): Promise<CadenceRun> {
  const run: CadenceRun = { orgs: 0, created: 0, videos: 0, skipped: [], costMicros: 0 };
  const orgs = await db
    .select()
    .from(organizations)
    .where(and(eq(organizations.paused, false), eq(organizations.emergencyStop, false), opts.organizationId != null ? eq(organizations.id, opts.organizationId) : undefined));

  for (const org of orgs) {
    if (autonomyOf(org) < CADENCE_MIN_AUTONOMY) continue;
    const auth = await authorize(db, org, "social_publishing", { now });
    if (auth.decision === "deny") continue;
    const prods = await db.select().from(products).where(and(eq(products.organizationId, org.id), eq(products.autonomous, true))).orderBy(products.id);
    if (!prods.length) continue;
    const live = await db.select({ kind: connectors.kind, config: connectors.config }).from(connectors).where(and(eq(connectors.organizationId, org.id), eq(connectors.status, "operational")));
    // A product posts on a channel only through its own account there or a shared one, never another product's.
    const canPost = (ch: Channel, productId: number) => live.some((r) => CHANNEL_KINDS[ch].includes(r.kind) && usableByProduct(r, productId));
    // Zero-budget mode never schedules a post that would cost money (X charges per post); publishing would refuse it anyway.
    const channels = (Object.keys(DAILY_POSTS) as Channel[]).filter((ch) => prods.some((p) => canPost(ch, p.id)) && !paidChannelBlocked(org, ch));
    if (!channels.length) continue;
    run.orgs++;
    const playbooks = await loadPlaybooks(db, org.id, channels, now).catch(() => new Map<Channel, ChannelPlaybook>());
    const trendsByProduct = new Map<number, string[]>();
    let budget = MAX_NEW_PER_RUN;
    let createdHere = 0;
    const notes: string[] = [];

    for (const dayStart of [utcDay(now), new Date(utcDay(now).getTime() + DAY)]) {
      const dayEnd = new Date(dayStart.getTime() + DAY);
      for (const channel of channels) {
        if (budget <= 0) break;
        const fullTarget = Math.min(DAILY_POSTS[channel] ?? 1, CHANNEL_RULES[channel]?.dailyLimit ?? 3);
        const pb = playbooks.get(channel);
        const worldwideUtc = PLATFORM_GUIDE[channel]?.bestHoursUtc ?? [];
        // Each product posts at its own audience's local peak hours; weekend rules follow the audience's local day.
        const plans = new Map(prods.map((p) => [p.id, planSlots(channel, p.audienceZone, dayStart, pb, worldwideUtc)]));
        const open = prods.filter((p) => {
          const pl = plans.get(p.id)!;
          return canPost(channel, p.id) && !(pl.isWeekend && pl.weekend === "skip");
        });
        if (!open.length) {
          if (dayStart.getTime() === utcDay(now).getTime() && prods.some((p) => canPost(channel, p.id))) notes.push(`${channel}: weekend for the audience, no post (professional audiences are offline)`);
          continue;
        }
        const lightOnly = open.every((p) => plans.get(p.id)!.isWeekend && plans.get(p.id)!.weekend === "light");
        const target = lightOnly ? Math.ceil(fullTarget / 2) : fullTarget;
        const existing = await db
          .select({ at: sql<Date>`coalesce(${posts.publishedAt}, ${posts.scheduledAt})`, productId: posts.productId, body: posts.body })
          .from(posts)
          .where(
            and(
              eq(posts.organizationId, org.id),
              eq(posts.channel, channel),
              inArray(posts.status, [...LIVE_STATUSES]),
              ne(posts.status, "draft"),
              // News Shorts keep their own pace (src/server/shorts) and do not use up the product posts' slots.
              notLike(posts.topic, "news: %"),
              gte(sql`coalesce(${posts.publishedAt}, ${posts.scheduledAt})`, dayStart),
              lt(sql`coalesce(${posts.publishedAt}, ${posts.scheduledAt})`, dayEnd),
            ),
          );
        const missing = target - existing.length;
        if (missing <= 0) continue;
        let hasVideoToday = existing.some((e) => /\[\[video:\d+\]\]/.test(e.body));
        const tried: number[] = [];
        for (let i = 0; i < missing; i++) {
          if (budget <= 0) break;
          // Spread across products: the one with the fewest posts on this channel today goes next.
          const perProduct = (id: number) => existing.filter((e) => e.productId === id).length;
          const product = [...open].sort((a, b) => perProduct(a.id) - perProduct(b.id) || a.id - b.id)[0]!;
          const plan = plans.get(product.id)!;
          const taken = [...existing.map((e) => new Date(e.at).getUTCHours()), ...tried];
          const soon = (h: number) => dayStart.getTime() + h * 3_600_000 < now.getTime() + 30 * 60_000;
          // On channels quiet at weekends, an hour that lands on the audience's local Saturday or Sunday is not used.
          const offDay = (h: number) => plan.weekend === "skip" && isLocalWeekend(new Date(dayStart.getTime() + h * 3_600_000), plan.tz);
          const h = slotHours(plan.bestUtc, plan.guideUtc, 24, taken).find((x) => !soon(x) && !offDay(x));
          if (h == null) break;
          tried.push(h);
          const when = new Date(dayStart.getTime() + h * 3_600_000 + ((i * 7) % 30) * 60_000);
          if (when.getTime() < now.getTime() + 30 * 60_000) continue; // too soon to publish at a good moment
          if (!trendsByProduct.has(product.id)) trendsByProduct.set(product.id, await trendLines(db, org.id, product.id, now).catch(() => []));
          budget--;
          const withVideo = EVERY_POST_VIDEO.includes(channel) || (VIDEO_CHANNELS.includes(channel) && !hasVideoToday);
          const r = await writeCadencePost({ db, org, product, channel, playbook: pb, trends: trendsByProduct.get(product.id)!, when, withVideo }).catch(
            (e: unknown): WriteResult => ({ ok: false, why: e instanceof Error ? e.message.slice(0, 160) : "error", costMicros: 0 }),
          );
          run.costMicros += r.costMicros;
          if (r.ok) {
            existing.push({ at: when, productId: product.id, body: r.media === "video" ? "[[video:0]]" : "" });
            if (r.media === "video") {
              hasVideoToday = true;
              run.videos++;
            }
            createdHere++;
            run.created++;
          } else notes.push(`${channel}: ${r.why}`);
          // A failing model stops this organisation's run instead of burning through every slot.
          if (!r.ok && /budget|stop|not configured|no ai/i.test(r.why)) budget = 0;
        }
      }
    }
    run.skipped.push(...notes.map((n) => `${org.name}: ${n}`));
    if (createdHere || notes.length) {
      await recordDecision(db, {
        organizationId: org.id,
        actor: "social_media",
        category: "social_publishing",
        action: "cadence.scheduled",
        rationale: `Daily cadence: scheduled ${createdHere} post(s) at each channel's best local hours for each product's audience (${prods.map((p) => `${p.name}: ${zoneOf(p.audienceZone).label}`).join("; ")}) (${channels.map((c) => `${c} ${DAILY_POSTS[c]}/day`).join(", ")}).${notes.length ? ` Skipped: ${notes.slice(0, 4).join("; ")}.` : ""} Publishing still follows the social_publishing policy (${auth.decision}).`,
        inputs: { created: createdHere, channels, skipped: notes.slice(0, 10) },
        policyDecision: auth.decision,
        outcome: createdHere ? "done" : "skipped",
      });
    }
  }
  return run;
}
