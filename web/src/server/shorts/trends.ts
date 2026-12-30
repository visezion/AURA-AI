import { safeFetch } from "../safe-fetch";
import { stripHtml } from "../research/sources/util";

/**
 * Google Trends "Trending now" (the public RSS feed at trends.google.com/trending/rss): the top searches in a country
 * right now, each with its rough search volume and the news articles Google links to it. A news Short only covers a
 * story people are actually searching for; the linked articles are also direct sources for it.
 */
export const TREND_GEOS = ["US", "GB", "NG", "IN", "CA", "AU", "ZA", "IE"] as const;

export type TrendNews = { title: string; url: string; outlet: string };
export type Trend = { id: string; term: string; traffic: number; geos: string[]; news: TrendNews[] };

/** "5000+" → 5000, "50K+" → 50000, "2M+" → 2000000. */
export function parseTraffic(s: string): number {
  const m = s.replace(/[,\s]/g, "").match(/^(\d+(?:\.\d+)?)([KkMm]?)\+?$/);
  if (!m) return 0;
  return Math.round(Number(m[1]) * (m[2]?.toLowerCase() === "k" ? 1_000 : m[2]?.toLowerCase() === "m" ? 1_000_000 : 1));
}

const tag = (block: string, name: string) => {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  return m ? stripHtml(m[1]!.replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, "$1"), 300).trim() : "";
};

/** Parses one country's Trending-now feed. */
export function parseTrendsFeed(xml: string, geo: string): Omit<Trend, "id">[] {
  const out: Omit<Trend, "id">[] = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const body = m[1]!;
    const term = tag(body, "title");
    if (!term) continue;
    const news: TrendNews[] = [];
    for (const n of body.matchAll(/<ht:news_item>([\s\S]*?)<\/ht:news_item>/gi)) {
      const title = tag(n[1]!, "ht:news_item_title");
      const url = tag(n[1]!, "ht:news_item_url").replace(/&amp;/g, "&");
      if (title && /^https:\/\//i.test(url)) news.push({ title, url, outlet: tag(n[1]!, "ht:news_item_source") || new URL(url).hostname.replace(/^www\./, "") });
    }
    out.push({ term, traffic: parseTraffic(tag(body, "ht:approx_traffic")), geos: [geo], news });
  }
  return out;
}

export const normTerm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

/** Reads every country's feed (failures skipped) and merges the same search across countries (volumes added). */
export async function collectTrends(opts: { signal?: AbortSignal; geos?: readonly string[]; fetcher?: (url: string) => Promise<string> } = {}): Promise<Trend[]> {
  const fetcher =
    opts.fetcher ??
    (async (url: string) => {
      const r = await safeFetch(url, { signal: opts.signal, accept: "application/rss+xml,application/xml;q=0.9,*/*;q=0.5" });
      if (r.status >= 400) throw new Error(`HTTP ${r.status}`);
      return r.text;
    });
  const geos = opts.geos ?? TREND_GEOS;
  const results = await Promise.allSettled(geos.map((g) => fetcher(`https://trends.google.com/trending/rss?geo=${g}`).then((xml) => parseTrendsFeed(xml, g))));
  const byTerm = new Map<string, Omit<Trend, "id">>();
  for (const r of results) {
    if (r.status !== "fulfilled") continue;
    for (const t of r.value) {
      const key = normTerm(t.term);
      const prev = byTerm.get(key);
      if (!prev) byTerm.set(key, { ...t, news: [...t.news] });
      else {
        prev.traffic += t.traffic;
        prev.geos.push(...t.geos.filter((g) => !prev.geos.includes(g)));
        for (const n of t.news) if (!prev.news.some((x) => x.url === n.url)) prev.news.push(n);
      }
    }
  }
  return [...byTerm.values()].sort((a, b) => b.traffic - a.traffic).map((t, i) => ({ ...t, id: `T${i + 1}` }));
}

/**
 * True when the headlines are really about the search: at least half of the search's words (all of them for one- or
 * two-word searches) appear in one headline. Stops a story being tied to a trend it only resembles.
 */
export function trendMatches(term: string, titles: string[]): boolean {
  const words = normTerm(term).split(" ").filter((w) => w.length >= 3 || /\d/.test(w));
  if (!words.length) return false;
  const need = words.length <= 2 ? words.length : Math.ceil(words.length / 2);
  return titles.some((t) => {
    const hay = ` ${normTerm(t)} `;
    return words.filter((w) => hay.includes(` ${w} `) || hay.includes(` ${w}s `)).length >= need;
  });
}

/** Search volume as people say it: 5000 → "5K+", 2000000 → "2M+". */
export function trafficLabel(n: number): string {
  if (n >= 1_000_000) return `${Math.round(n / 100_000) / 10}M+`;
  if (n >= 1_000) return `${Math.round(n / 100) / 10}K+`;
  return n > 0 ? `${n}+` : "";
}
