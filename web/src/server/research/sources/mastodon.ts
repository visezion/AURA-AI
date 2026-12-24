import { researchFetchJson } from "../http";
import type { EvidenceItem, ResearchSource } from "../types";
import { cleanText, firstLine, num, stripHtml, toDate } from "./util";

type Status = {
  url?: string | null;
  content?: string;
  spoiler_text?: string;
  sensitive?: boolean;
  created_at?: string;
  reblogs_count?: number;
  favourites_count?: number;
  replies_count?: number;
};

const STOP = new Set(["the", "and", "for", "with", "that", "this", "from", "how", "what", "are", "you", "your", "not"]);

/** Turns a free-text query into up to three hashtags: the joined phrase (short queries) and its main words. */
export function queryToHashtags(query: string): string[] {
  const words = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 3 && !STOP.has(w));
  const tags: string[] = [];
  if (words.length >= 2 && words.length <= 3) tags.push(words.join(""));
  for (const w of words) if (!tags.includes(w)) tags.push(w);
  return tags.slice(0, 3);
}

/** Public hashtag timeline on mastodon.social (no authentication). */
export const mastodon: ResearchSource = {
  id: "mastodon",
  label: "Mastodon",
  unavailableReason: () => "",
  async search(query, opts = {}) {
    const limit = Math.min(Math.max(opts.limit ?? 10, 1), 40);
    const tags = queryToHashtags(query);
    if (!tags.length) return [];
    const perTag = Math.max(Math.ceil(limit / tags.length), 5);
    const out = new Map<string, EvidenceItem>();
    for (const tag of tags) {
      const list = await researchFetchJson<Status[]>(
        `https://mastodon.social/api/v1/timelines/tag/${encodeURIComponent(tag)}?limit=${Math.min(perTag, 40)}`,
        { signal: opts.signal },
      );
      for (const s of Array.isArray(list) ? list : []) {
        if (!s.url || s.sensitive || out.has(s.url)) continue;
        const text = stripHtml(s.content);
        if (!text) continue;
        const published = toDate(s.created_at);
        if (opts.since && published && published < opts.since) continue;
        out.set(s.url, {
          source: "mastodon",
          url: s.url,
          title: cleanText(s.spoiler_text || firstLine(text), 200),
          excerpt: text,
          publishedAt: published,
          signals: { reblogs: num(s.reblogs_count), favourites: num(s.favourites_count), replies: num(s.replies_count) },
        });
      }
    }
    return [...out.values()].slice(0, limit);
  },
};
