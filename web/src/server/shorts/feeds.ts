import { fetchFeed } from "../research/rss";

/**
 * Public news feeds the trending-news Shorts read: headlines and summaries only, the same text every feed reader
 * shows. A story is "trending" when several of these outlets cover it at once (see pickStories). Google News is read
 * for its ranking only; its links are redirects, so its items are never used as sources.
 */
export const NEWS_FEEDS: { outlet: string; url: string; rankOnly?: boolean }[] = [
  { outlet: "BBC News", url: "https://feeds.bbci.co.uk/news/rss.xml" },
  { outlet: "BBC News", url: "https://feeds.bbci.co.uk/news/world/rss.xml" },
  { outlet: "BBC News", url: "https://feeds.bbci.co.uk/news/technology/rss.xml" },
  { outlet: "BBC News", url: "https://feeds.bbci.co.uk/news/business/rss.xml" },
  { outlet: "BBC News", url: "https://feeds.bbci.co.uk/news/science_and_environment/rss.xml" },
  { outlet: "BBC News", url: "https://feeds.bbci.co.uk/news/entertainment_and_arts/rss.xml" },
  { outlet: "The Guardian", url: "https://www.theguardian.com/world/rss" },
  { outlet: "The Guardian", url: "https://www.theguardian.com/uk/technology/rss" },
  { outlet: "The Guardian", url: "https://www.theguardian.com/science/rss" },
  { outlet: "NPR", url: "https://feeds.npr.org/1001/rss.xml" },
  { outlet: "Al Jazeera", url: "https://www.aljazeera.com/xml/rss/all.xml" },
  { outlet: "Sky News", url: "https://feeds.skynews.com/feeds/rss/world.xml" },
  { outlet: "CBS News", url: "https://www.cbsnews.com/latest/rss/main" },
  { outlet: "France 24", url: "https://www.france24.com/en/rss" },
  { outlet: "DW", url: "https://rss.dw.com/rdf/rss-en-all" },
  { outlet: "The Verge", url: "https://www.theverge.com/rss/index.xml" },
  { outlet: "TechCrunch", url: "https://techcrunch.com/feed/" },
  { outlet: "Ars Technica", url: "https://feeds.arstechnica.com/arstechnica/index" },
  { outlet: "Engadget", url: "https://www.engadget.com/rss.xml" },
  { outlet: "ESPN", url: "https://www.espn.com/espn/rss/news" },
  { outlet: "Variety", url: "https://variety.com/feed/" },
  { outlet: "ScienceDaily", url: "https://www.sciencedaily.com/rss/top/science.xml" },
  { outlet: "Google News", url: "https://news.google.com/rss?hl=en-US&gl=US&ceid=US:en", rankOnly: true },
];

export type Headline = { id: number; outlet: string; title: string; summary: string; url: string; publishedAt: Date | null; rankOnly: boolean };

/** Headlines are this fresh or newer (items without a date are kept: some feeds omit it). */
const MAX_AGE_MS = 36 * 3_600_000;
const PER_FEED = 30;

/** "Title - Outlet" (Google News) → the outlet's name. */
export function googleNewsOutlet(title: string): string | null {
  const m = title.match(/\s[-–—]\s([^-–—]{2,60})$/);
  return m ? m[1]!.trim() : null;
}

/** Reads every feed (failures are skipped), drops old and duplicate items, and numbers the rest. */
export async function collectHeadlines(opts: { signal?: AbortSignal; now?: Date; feeds?: typeof NEWS_FEEDS; fetcher?: typeof fetchFeed } = {}): Promise<Headline[]> {
  const now = (opts.now ?? new Date()).getTime();
  const fetcher = opts.fetcher ?? fetchFeed;
  const feeds = opts.feeds ?? NEWS_FEEDS;
  const results = await Promise.allSettled(feeds.map((f) => fetcher(f.url, opts.signal).then((items) => ({ f, items: items.slice(0, PER_FEED) }))));
  const out: Headline[] = [];
  const seen = new Set<string>();
  for (const r of results) {
    if (r.status !== "fulfilled") continue;
    const { f, items } = r.value;
    for (const it of items) {
      if (it.publishedAt && now - it.publishedAt.getTime() > MAX_AGE_MS) continue;
      const title = it.title.replace(/\s+/g, " ").trim();
      const key = title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      if (!title || key.length < 12 || seen.has(key)) continue;
      seen.add(key);
      const outlet = f.rankOnly ? (googleNewsOutlet(title) ?? f.outlet) : f.outlet;
      out.push({
        id: out.length + 1,
        outlet,
        title: f.rankOnly ? title.replace(/\s[-–—]\s[^-–—]{2,60}$/, "") : title,
        summary: f.rankOnly ? "" : it.excerpt.replace(/\s+/g, " ").trim().slice(0, 400),
        url: it.url,
        publishedAt: it.publishedAt,
        rankOnly: !!f.rankOnly,
      });
    }
  }
  return out;
}
