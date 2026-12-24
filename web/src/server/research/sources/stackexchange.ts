import { researchFetchJson } from "../http";
import type { EvidenceItem, ResearchSource } from "../types";
import { envValue, num, stripHtml, toDate } from "./util";

type Question = {
  link?: string;
  title?: string;
  body?: string;
  score?: number;
  answer_count?: number;
  view_count?: number;
  creation_date?: number;
};
type Response = { items?: Question[]; backoff?: number; quota_remaining?: number };

// The API asks clients to pause after a `backoff` field; remembered per process.
let backoffUntil = 0;
let quotaExhausted = false;

export function resetStackExchangeState(): void {
  backoffUntil = 0;
  quotaExhausted = false;
}

export function makeStackExchange(site = "stackoverflow"): ResearchSource {
  return {
    id: "stackexchange",
    label: "Stack Exchange",
    unavailableReason: () => "",
    async search(query, opts = {}) {
      if (Date.now() < backoffUntil) {
        throw new Error(`Stack Exchange asked us to back off; retry in about ${Math.ceil((backoffUntil - Date.now()) / 1000)} seconds.`);
      }
      if (quotaExhausted) throw new Error("Stack Exchange daily quota is used up; set STACKEXCHANGE_KEY for a higher quota.");
      const limit = Math.min(Math.max(opts.limit ?? 10, 1), 30);
      const p = new URLSearchParams({
        q: query,
        site: envValue("STACKEXCHANGE_SITE") || site,
        order: "desc",
        sort: "relevance",
        pagesize: String(limit),
        filter: "withbody",
      });
      if (opts.since) p.set("fromdate", String(Math.floor(opts.since.getTime() / 1000)));
      const key = envValue("STACKEXCHANGE_KEY");
      if (key) p.set("key", key);
      const data = await researchFetchJson<Response>(`https://api.stackexchange.com/2.3/search/advanced?${p}`, { signal: opts.signal });
      if (typeof data.backoff === "number" && data.backoff > 0) backoffUntil = Date.now() + data.backoff * 1000;
      if (typeof data.quota_remaining === "number" && data.quota_remaining <= 0) quotaExhausted = true;
      const items: EvidenceItem[] = [];
      for (const q of data.items ?? []) {
        if (!q.link || !q.title) continue;
        items.push({
          source: "stackexchange",
          url: q.link,
          title: stripHtml(q.title, 300),
          excerpt: stripHtml(q.body),
          publishedAt: toDate(q.creation_date, "seconds"),
          signals: { score: num(q.score), answer_count: num(q.answer_count), view_count: num(q.view_count) },
        });
      }
      return items;
    },
  };
}

export const stackexchange = makeStackExchange();
