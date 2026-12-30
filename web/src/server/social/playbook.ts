import { and, desc, eq, gte, inArray, isNotNull, notLike } from "drizzle-orm";
import type { Db } from "@/db";
import { posts, type Channel, type Post } from "@/db/schema";

/**
 * How each platform rewards posts, so the agents write for reach and followers instead of only for the plan.
 * Two layers: general platform guidance (what the platforms document and what is widely observed), and what was
 * measured on the organisation's own accounts, which wins once there is enough evidence.
 */
export type PlatformGuide = {
  name: string;
  /** Starting posting hours (UTC) until the account's own numbers say otherwise. */
  bestHoursUtc: number[];
  hashtags: { min: number; max: number; style: string };
  tips: string[];
};

export const PLATFORM_GUIDE: Partial<Record<Channel, PlatformGuide>> = {
  mastodon: {
    name: "Mastodon",
    bestHoursUtc: [14, 18],
    hashtags: { min: 1, max: 3, style: "CamelCase (#OpenSource, not #opensource): most servers only find posts by hashtag, and screen readers read CamelCase correctly" },
    tips: [
      "Hashtags are how new people find you on Mastodon: there is no algorithmic feed, so every post needs one to three relevant ones.",
      "Write like a person in a conversation; announcements that read like ads get muted.",
      "Images need alt text; posts with a picture and alt text get boosted more.",
      "Boosts (reblogs) are what reach new followers: give people something worth sharing, such as a tip, a how-to or a useful link.",
    ],
  },
  bluesky: {
    name: "Bluesky",
    bestHoursUtc: [15, 19],
    hashtags: { min: 0, max: 2, style: "few and specific; topic feeds pick posts up by keywords and hashtags" },
    tips: [
      "Lead with the interesting part in the first line; the feed shows the whole post, so the opening decides if people stop.",
      "Posts with an image get noticeably more likes and reposts than text-only posts.",
      "Conversational posts and honest questions get replies, and replies push the post to more feeds.",
      "Reposts and quote posts are what bring new followers: share something useful, not only product news.",
    ],
  },
  linkedin: {
    name: "LinkedIn",
    bestHoursUtc: [8, 12],
    hashtags: { min: 0, max: 3, style: "at the end, broad professional topics (#Marketing, #SaaS)" },
    tips: [
      "Only the first two lines (about 140 characters) show before \"see more\": make them a hook that promises a lesson or a result.",
      "Short paragraphs with line breaks; one idea per paragraph.",
      "A lesson learned or a behind-the-scenes story outperforms a product announcement.",
      "End with a genuine question so people comment; comments in the first hour decide the reach.",
      "Posts with an external link get less reach: keep the link near the end.",
    ],
  },
  x: {
    name: "X",
    bestHoursUtc: [13, 16],
    hashtags: { min: 0, max: 1, style: "at most one, only for a live topic" },
    tips: [
      "Short and specific; one clear idea per post.",
      "Posts with an external link get less reach; make the post useful on its own.",
      "Images and short lists earn more reposts.",
    ],
  },
  facebook: {
    name: "Facebook",
    bestHoursUtc: [13, 17],
    hashtags: { min: 0, max: 2, style: "optional, specific" },
    tips: [
      "Pictures and short videos get far more reach than text with a link.",
      "Ask a question the audience can answer in a few words.",
      "Keep it short: the first sentence carries the post.",
    ],
  },
  tiktok: {
    name: "TikTok",
    bestHoursUtc: [18, 21],
    hashtags: { min: 3, max: 5, style: "mix of niche and broad topic tags" },
    tips: ["The caption should name the problem in the first words.", "Use niche hashtags people in the audience follow."],
  },
  instagram: {
    name: "Instagram",
    bestHoursUtc: [12, 18],
    hashtags: { min: 3, max: 5, style: "specific to the niche; avoid generic tags" },
    tips: ["The first line of the caption is the hook.", "Saves and shares matter more than likes: teach something."],
  },
  blog: {
    name: "Blog",
    bestHoursUtc: [9],
    hashtags: { min: 0, max: 0, style: "none in the text (tags are set separately)" },
    tips: ["A specific, searchable title wins long-term views.", "Answer one question completely."],
  },
  threads: {
    name: "Threads",
    bestHoursUtc: [12, 18],
    hashtags: { min: 0, max: 1, style: "Threads links one topic tag per post; pick the single most specific one" },
    tips: ["Conversational, opinionated first lines get replies; replies drive reach on Threads.", "Short paragraphs; no walls of text.", "Ask a real question only when you want answers."],
  },
  youtube: {
    name: "YouTube Shorts",
    bestHoursUtc: [15, 19],
    hashtags: { min: 1, max: 3, style: "#Shorts plus one or two topic tags in the description" },
    tips: [
      "The first line becomes the video title (under 100 characters): make it a searchable promise, not a slogan.",
      "The description explains what the viewer learns and where to go next.",
      "Search drives Shorts discovery: use the words people type, such as the problem and the tool names.",
    ],
  },
  pinterest: {
    name: "Pinterest",
    bestHoursUtc: [20, 14],
    hashtags: { min: 0, max: 0, style: "none: Pinterest ranks by keywords in the title and description" },
    tips: [
      "Pinterest is a search engine: the first line is the Pin title, so put the main keyword there.",
      "Describe what the person will get from clicking, in natural keyword-rich sentences.",
      "Every Pin links to a page; the link is the point.",
    ],
  },
  telegram: {
    name: "Telegram",
    bestHoursUtc: [9, 18],
    hashtags: { min: 0, max: 2, style: "optional; channels are followed directly, so tags matter little" },
    tips: ["Subscribers chose to follow: give them news, a tip or an update worth getting a notification for.", "Keep it scannable: one idea, a short list, one link."],
  },
  reddit: {
    name: "Reddit",
    bestHoursUtc: [13, 16],
    hashtags: { min: 0, max: 0, style: "none: hashtags look like spam on Reddit" },
    tips: [
      "The first line is the post title: plain, specific and honest, never clickbait.",
      "This is the product's own community: share updates, how-tos and questions for users, and say plainly that you make the product.",
      "No marketing tone; Reddit readers reward detail and candour.",
    ],
  },
  google_business: {
    name: "Google Business Profile",
    bestHoursUtc: [9, 11],
    hashtags: { min: 0, max: 0, style: "none" },
    tips: ["Lead with what is new or useful for local customers.", "Keep it under 300 words; the first 100 characters show in search.", "One clear next step (visit, learn more, book)."],
  },
};

/** Things AURA never does to gain followers: they break platform rules and get accounts limited or banned. */
export const NEVER_DO = [
  "buy followers, likes or views",
  "follow and unfollow accounts in bulk",
  "ask people to like, repost or follow (engagement bait)",
  "stuff posts with hashtags",
  "post the same text again and again",
  "reply to strangers with promotions",
];

/** Engagement weights: shares reach new people, so they count most; replies next; likes least. */
const WEIGHTS: Record<string, number> = { reposts: 3, reblogs: 3, shares: 3, quotes: 3, replies: 2, comments: 2, likes: 1, favourites: 1, reactions: 1 };

/** Weighted engagement of one post, or null when the platform never reported numbers for it. */
export function reachScore(m: Record<string, number> | null | undefined): number | null {
  if (!m) return null;
  let total = 0;
  let any = false;
  for (const [k, v] of Object.entries(m)) {
    if (typeof v !== "number" || !Number.isFinite(v) || k === "views" || k === "impressions") continue;
    total += v * (WEIGHTS[k] ?? 1);
    any = true;
  }
  return any ? total : null;
}

const HASHTAG = /(^|\s)#[\p{L}\p{N}_]+/gu;
export const hashtagCount = (text: string) => (text.match(HASHTAG) ?? []).length;
const plain = (body: string) => body.replace(/\[\[(image|video):\d+\]\]/g, "").replace(/https?:\/\/\S+/g, "").trim();

/** Post traits that are compared against each other. */
export function postTraits(body: string, publishedAt: Date | null): Record<string, string> {
  const text = plain(body);
  const tags = hashtagCount(text);
  const len = text.length;
  const t: Record<string, string> = {
    picture: /\[\[(image|video):\d+\]\]/.test(body) ? "with a picture" : "text only",
    hashtags: tags === 0 ? "no hashtags" : tags <= 2 ? "1-2 hashtags" : "3 or more hashtags",
    length: len < 120 ? "short (under 120 characters)" : len < 260 ? "medium (120-260 characters)" : "long (over 260 characters)",
    question: /\?/.test(text) ? "asks a question" : "no question",
    link: /https?:\/\//.test(body) ? "with a link" : "no link",
  };
  if (publishedAt) {
    const h = publishedAt.getUTCHours();
    const start = Math.floor(h / 4) * 4;
    t.time = `${String(start).padStart(2, "0")}:00-${String(start + 4).padStart(2, "0")}:00 UTC`;
  }
  return t;
}

export const MIN_GROUP_POSTS = 3;
export const MIN_RATIO = 1.5;

const TRAIT_LABEL: Record<string, string> = { picture: "Pictures", hashtags: "Hashtags", length: "Length", question: "Questions", link: "Links", time: "Posting time" };

export type MeasuredInsight = { trait: string; best: string; worst: string; bestAvg: number; worstAvg: number; bestPosts: number; worstPosts: number; text: string };

type Scored = { id: number; body: string; publishedAt: Date | null; score: number; url: string | null };

/** Compares groups of posts per trait; returns an insight only with enough posts per group and a clear gap. */
export function learnFromPosts(rows: Scored[]): MeasuredInsight[] {
  const traits = rows.map((r) => ({ r, t: postTraits(r.body, r.publishedAt) }));
  const out: MeasuredInsight[] = [];
  for (const trait of Object.keys(TRAIT_LABEL)) {
    const groups = new Map<string, { n: number; sum: number }>();
    for (const { r, t } of traits) {
      const g = t[trait];
      if (!g) continue;
      const cur = groups.get(g) ?? { n: 0, sum: 0 };
      cur.n++;
      cur.sum += r.score;
      groups.set(g, cur);
    }
    const usable = [...groups.entries()].filter(([, g]) => g.n >= MIN_GROUP_POSTS).map(([k, g]) => ({ k, n: g.n, avg: g.sum / g.n }));
    if (usable.length < 2) continue;
    usable.sort((a, b) => b.avg - a.avg);
    const best = usable[0]!;
    const worst = usable[usable.length - 1]!;
    if (best.avg < 1 || best.avg < MIN_RATIO * worst.avg) continue;
    out.push({
      trait,
      best: best.k,
      worst: worst.k,
      bestAvg: best.avg,
      worstAvg: worst.avg,
      bestPosts: best.n,
      worstPosts: worst.n,
      text: `${TRAIT_LABEL[trait]}: posts ${best.k} averaged ${best.avg.toFixed(1)} weighted interactions (${best.n} posts) versus ${worst.avg.toFixed(1)} for ${worst.k} (${worst.n} posts).`,
    });
  }
  return out;
}

export type ChannelPlaybook = {
  channel: Channel;
  guide: PlatformGuide | null;
  /** Published posts with platform numbers in the learning window. */
  measuredPosts: number;
  insights: MeasuredInsight[];
  bestHourUtc: number;
  hourSource: "measured" | "guidance";
  topPosts: { id: number; score: number; excerpt: string; url: string | null }[];
};

export const LEARN_DAYS = 90;

/** Builds the playbook of one channel from already-loaded posts (pure; see loadPlaybooks). */
export function buildPlaybook(channel: Channel, rows: Scored[]): ChannelPlaybook {
  const guide = PLATFORM_GUIDE[channel] ?? null;
  const insights = learnFromPosts(rows);
  const timeWin = insights.find((i) => i.trait === "time");
  const measuredHour = timeWin ? Number(timeWin.best.slice(0, 2)) + 1 : null;
  const topPosts = [...rows]
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((r) => ({ id: r.id, score: r.score, excerpt: plain(r.body).replace(/\s+/g, " ").slice(0, 220), url: r.url }));
  return {
    channel,
    guide,
    measuredPosts: rows.length,
    insights,
    bestHourUtc: measuredHour ?? guide?.bestHoursUtc[0] ?? 9,
    hourSource: measuredHour != null ? "measured" : "guidance",
    topPosts,
  };
}

/** Loads the organisation's measured posts (all products: the audience belongs to the account) and builds playbooks. */
export async function loadPlaybooks(db: Db, organizationId: number, channels: Channel[], now = new Date()): Promise<Map<Channel, ChannelPlaybook>> {
  const out = new Map<Channel, ChannelPlaybook>();
  const list = [...new Set(channels)];
  if (!list.length) return out;
  const since = new Date(now.getTime() - LEARN_DAYS * 86_400_000);
  const rows: Pick<Post, "id" | "channel" | "body" | "publishedAt" | "metrics" | "externalUrl">[] = await db
    .select({ id: posts.id, channel: posts.channel, body: posts.body, publishedAt: posts.publishedAt, metrics: posts.metrics, externalUrl: posts.externalUrl })
    .from(posts)
    // News Shorts are a different kind of post; their numbers would teach the product posts the wrong lessons.
    .where(and(eq(posts.organizationId, organizationId), eq(posts.status, "published"), inArray(posts.channel, list), isNotNull(posts.metrics), gte(posts.publishedAt, since), notLike(posts.topic, "news: %")))
    .orderBy(desc(posts.publishedAt))
    .limit(600);
  for (const channel of list) {
    const scored: Scored[] = [];
    for (const r of rows) {
      if (r.channel !== channel) continue;
      const score = reachScore(r.metrics);
      if (score !== null) scored.push({ id: r.id, body: r.body, publishedAt: r.publishedAt, score, url: r.externalUrl });
    }
    out.set(channel, buildPlaybook(channel, scored));
  }
  return out;
}

/** The playbook as prompt text for the writing agent. Post excerpts are the account's own earlier posts. */
export function playbookPrompt(pb: ChannelPlaybook | undefined): string {
  if (!pb?.guide) return "";
  const g = pb.guide;
  const lines = [
    `GROWTH PLAYBOOK FOR ${g.name.toUpperCase()} (aim: reach new people and earn followers, honestly)`,
    ...g.tips.map((t) => `- ${t}`),
    `- Hashtags: ${g.hashtags.min === g.hashtags.max ? `exactly ${g.hashtags.max}` : `${g.hashtags.min} to ${g.hashtags.max}`}, ${g.hashtags.style}.`,
    `- Never: ${NEVER_DO.join("; ")}.`,
  ];
  if (pb.insights.length) {
    lines.push(`Measured on this account (${pb.measuredPosts} posts with numbers; these beat the general advice):`);
    lines.push(...pb.insights.map((i) => `- ${i.text}`));
  } else {
    lines.push(`Measured on this account: not enough posts with numbers yet (${pb.measuredPosts}); follow the general advice.`);
  }
  if (pb.topPosts.length) {
    lines.push("This account's best posts so far (match their style, never copy their words):");
    lines.push(...pb.topPosts.map((p) => `- "${p.excerpt}"`));
  }
  return lines.join("\n");
}

/** Drops hashtags beyond the platform limit, last ones first, and tidies the spacing left behind. */
export function limitHashtags(body: string, max: number): string {
  let excess = hashtagCount(plain(body)) - max;
  if (excess <= 0) return body;
  const matches = [...body.matchAll(/(^|\s)#[\p{L}\p{N}_]+/gu)];
  let out = body;
  for (let i = matches.length - 1; i >= 0 && excess > 0; i--) {
    const m = matches[i]!;
    const start = m.index! + m[1]!.length;
    out = out.slice(0, start) + out.slice(start + m[0].length - m[1]!.length);
    excess--;
  }
  return out
    .split("\n")
    .map((l) => l.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
