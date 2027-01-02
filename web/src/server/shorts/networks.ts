import type { Channel, NewsShortsSettings } from "@/db/schema";
import { CHANNEL_RULES } from "../policy";
import { NEWS_CATEGORIES, type NewsCategory } from "./script";
import { AI_NOTE, NEWS_CREDITS_HEADING, NEWS_SOURCES_HEADING } from "./topic";

/**
 * Where the news videos go. They grow the organisation's own pages (audience, followers); they never advertise a
 * product. The admin picks, for each video network, which story categories it gets (Settings › News Shorts): one video
 * is made per story and posted to every connected network that wants its category, with a caption fitted to it.
 */
export const NEWS_NETWORKS = ["youtube", "tiktok", "facebook", "instagram", "telegram", "mastodon"] as const satisfies readonly Channel[];
export type NewsNetwork = (typeof NEWS_NETWORKS)[number];

export const NETWORK_NAMES: Record<NewsNetwork, string> = {
  youtube: "YouTube Shorts",
  tiktok: "TikTok",
  facebook: "Facebook",
  instagram: "Instagram Reels",
  telegram: "Telegram",
  mastodon: "Mastodon",
};

export const CATEGORY_NAMES: Record<NewsCategory, string> = {
  world: "World",
  politics: "Politics",
  business: "Business",
  tech: "Tech",
  science: "Science",
  health: "Health",
  sports: "Sports",
  entertainment: "Entertainment",
  other: "Other",
};

const isCategory = (c: unknown): c is NewsCategory => typeof c === "string" && (NEWS_CATEGORIES as readonly string[]).includes(c);

/** Each network's chosen categories. Nothing saved yet: YouTube gets every category (how the videos started). */
export function networkCategories(settings: Pick<NewsShortsSettings, "networks"> | null | undefined): Record<NewsNetwork, NewsCategory[]> {
  const saved = settings?.networks;
  const out = {} as Record<NewsNetwork, NewsCategory[]>;
  for (const n of NEWS_NETWORKS) {
    if (!saved) out[n] = n === "youtube" ? [...NEWS_CATEGORIES] : [];
    else out[n] = NEWS_CATEGORIES.filter((c) => (saved[n] ?? []).some((x) => x === c && isCategory(x)));
  }
  return out;
}

/** Networks that want at least one category. */
export const chosenNetworks = (cats: Record<NewsNetwork, NewsCategory[]>): NewsNetwork[] => NEWS_NETWORKS.filter((n) => cats[n].length > 0);

/** The categories worth a story, given the networks that are connected: every category at least one of them wants. */
export function wantedCategories(cats: Record<NewsNetwork, NewsCategory[]>, live: readonly NewsNetwork[]): NewsCategory[] {
  return NEWS_CATEGORIES.filter((c) => live.some((n) => cats[n].includes(c)));
}

/** The connected networks a story of this category goes to. */
export const networksFor = (category: NewsCategory, cats: Record<NewsNetwork, NewsCategory[]>, live: readonly NewsNetwork[]): NewsNetwork[] => live.filter((n) => cats[n].includes(category));

export type CaptionParts = { title: string; summary: string; sources: { outlet: string; url: string }[]; credits: string[]; hashtags: string[] };

const SHORT_AI_NOTE = "AI voice; summary written with AI from the reports named and checked against them. Stock pictures are illustrative.";

/** The first sentences of a text that fit in max characters (at least the first sentence, cut at a word if needed). */
function firstSentences(text: string, max: number): string {
  const parts = text.match(/[^.!?]+[.!?]+["”’)]*\s*|[^.!?]+$/g) ?? [text];
  let out = "";
  for (const p of parts) {
    if ((out + p).trim().length > max) break;
    out += p;
  }
  if (out.trim()) return out.trim();
  const cut = text.slice(0, Math.max(0, max - 1));
  return `${cut.slice(0, cut.lastIndexOf(" ") > 20 ? cut.lastIndexOf(" ") : cut.length).trim()}…`;
}

const tagLine = (tags: string[], n: number) =>
  tags
    .filter((t, i, a) => a.findIndex((x) => x.toLowerCase() === t.toLowerCase()) === i)
    .slice(0, n)
    .map((t) => `#${t}`)
    .join(" ");

/**
 * The caption for one network: as much as fits its length limit, richest first. The outlets, the picture credits
 * (their licences ask for them) and the AI note are always kept; a network too short for them gets null.
 * The "Sources:" heading stays in every caption, so repeat checks compare only the story part (see newsCore).
 */
export function newsCaption(channel: NewsNetwork, p: CaptionParts): string | null {
  const max = CHANNEL_RULES[channel]?.maxLength ?? 2000;
  const tags = ["News", ...p.hashtags];
  const sources = p.sources.filter((s, i, a) => a.findIndex((x) => x.outlet === s.outlet) === i);
  const tiers: (() => string)[] = [
    () =>
      [p.title, "", p.summary, "", NEWS_SOURCES_HEADING, ...sources.slice(0, 4).map((s) => `- ${s.outlet}: ${s.url}`), ...(p.credits.length ? ["", NEWS_CREDITS_HEADING, ...p.credits.slice(0, 8).map((c) => `- ${c}`)] : []), "", AI_NOTE, "", tagLine(tags, 5)].join("\n"),
    () =>
      [p.title, "", p.summary, "", `${NEWS_SOURCES_HEADING} ${sources.slice(0, 2).map((s) => `${s.outlet} ${s.url}`).join(" · ")}`, ...(p.credits.length ? [`${NEWS_CREDITS_HEADING} ${p.credits.slice(0, 6).join("; ")}`] : []), SHORT_AI_NOTE, tagLine(tags, 3)].join("\n"),
    () =>
      [p.title, "", firstSentences(p.summary, 180), "", `${NEWS_SOURCES_HEADING} ${sources.map((s) => s.outlet).join(", ")}${sources[0] ? ` ${sources[0].url}` : ""}`, ...(p.credits.length ? [`${NEWS_CREDITS_HEADING} ${p.credits.slice(0, 6).join("; ")}`] : []), SHORT_AI_NOTE, tagLine(tags, 2)].join("\n"),
    () => [p.title, "", `${NEWS_SOURCES_HEADING} ${sources.map((s) => s.outlet).join(", ")}`, ...(p.credits.length ? [`${NEWS_CREDITS_HEADING} ${p.credits.join("; ")}`] : []), SHORT_AI_NOTE].join("\n"),
  ];
  for (const t of tiers) {
    const text = t().trim();
    if (text.length <= max) return text;
  }
  return null;
}
