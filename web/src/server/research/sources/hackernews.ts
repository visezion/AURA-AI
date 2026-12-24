import { researchFetchJson } from "../http";
import type { EvidenceItem, ResearchSource } from "../types";
import { cleanText, num, stripHtml, toDate } from "./util";

type Hit = {
  objectID: string;
  title?: string | null;
  story_title?: string | null;
  story_text?: string | null;
  comment_text?: string | null;
  points?: number | null;
  num_comments?: number | null;
  created_at?: string | null;
  created_at_i?: number | null;
};

/** Hacker News via the official Algolia HN Search API (no key). */
export const hackernews: ResearchSource = {
  id: "hackernews",
  label: "Hacker News",
  unavailableReason: () => "",
  async search(query, opts = {}) {
    const limit = Math.min(Math.max(opts.limit ?? 10, 1), 30);
    const endpoint = opts.since ? "search_by_date" : "search";
    const p = new URLSearchParams({ query, tags: "(story,comment)", hitsPerPage: String(limit) });
    if (opts.since) p.set("numericFilters", `created_at_i>${Math.floor(opts.since.getTime() / 1000)}`);
    const data = await researchFetchJson<{ hits?: Hit[] }>(`https://hn.algolia.com/api/v1/${endpoint}?${p}`, { signal: opts.signal });
    const items: EvidenceItem[] = [];
    for (const h of data.hits ?? []) {
      if (!h.objectID) continue;
      const isComment = h.comment_text != null;
      const body = isComment ? stripHtml(h.comment_text) : stripHtml(h.story_text);
      const title = isComment ? cleanText(`Comment on: ${h.story_title ?? "a Hacker News story"}`, 300) : cleanText(h.title ?? "", 300);
      if (!title && !body) continue;
      items.push({
        source: "hackernews",
        url: `https://news.ycombinator.com/item?id=${encodeURIComponent(h.objectID)}`,
        title,
        excerpt: body,
        publishedAt: toDate(h.created_at),
        signals: { points: num(h.points), num_comments: num(h.num_comments) },
      });
    }
    return items;
  },
};
