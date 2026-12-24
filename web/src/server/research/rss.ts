import { safeFetch } from "../safe-fetch";
import { cleanText, stripHtml, toDate } from "./sources/util";
import type { EvidenceItem } from "./types";

const decodeCdata = (s: string) => s.replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, "$1");

function tag(block: string, name: string): string | null {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  return m ? decodeCdata(m[1]!) : null;
}

/** Entities in feed text fields that are not HTML: decode via the HTML stripper (it handles entities). */
const plain = (s: string | null, max?: number) => {
  if (!s) return "";
  // Atom/RSS often carry HTML escaped as entities (&lt;p&gt;): unescape it once so the tags can be stripped.
  const html = !/<[a-z/]/i.test(s) && /&lt;/.test(s) ? s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&") : s;
  return stripHtml(html, max);
};

function atomLink(block: string): string | null {
  const links = [...block.matchAll(/<link\b([^>]*?)\/?>/gi)].map((m) => m[1]!);
  const pick = links.find((a) => /rel=["']alternate["']/i.test(a)) ?? links.find((a) => !/rel=/i.test(a)) ?? links[0];
  return pick?.match(/href=["']([^"']+)["']/i)?.[1]?.replace(/&amp;/g, "&") ?? null;
}

/** Parses RSS 2.0 and Atom feed XML (no dependencies). */
export function parseFeed(xml: string, feedUrl: string): EvidenceItem[] {
  const out: EvidenceItem[] = [];
  const blocks = [...xml.matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi)].map((m) => ({ kind: m[1]!.toLowerCase(), body: m[2]! }));
  for (const { kind, body } of blocks) {
    const title = plain(tag(body, "title"), 300);
    let link = kind === "entry" ? atomLink(body) : tag(body, "link")?.trim() || null;
    if (!link && kind === "item") {
      const guid = tag(body, "guid")?.trim();
      if (guid && /^https?:\/\//i.test(guid)) link = guid;
    }
    if (!link) continue;
    let url: string;
    try {
      url = new URL(link.trim(), feedUrl).toString();
    } catch {
      continue;
    }
    const desc = tag(body, "content:encoded") ?? tag(body, "description") ?? tag(body, "summary") ?? tag(body, "content");
    out.push({
      source: "rss",
      url,
      title: title || cleanText(url, 300),
      excerpt: plain(desc),
      publishedAt: toDate(plain(tag(body, "pubDate") ?? tag(body, "published") ?? tag(body, "updated") ?? tag(body, "dc:date")) || null),
      signals: {},
    });
  }
  return out;
}

/** Fetches and parses a feed through the SSRF-safe fetch (feed URLs are user-provided). */
export async function fetchFeed(url: string, signal?: AbortSignal): Promise<EvidenceItem[]> {
  const res = await safeFetch(url, { signal, accept: "application/rss+xml,application/atom+xml,application/xml;q=0.9,text/xml;q=0.9,*/*;q=0.5" });
  if (res.status >= 400) throw new Error(`The feed returned HTTP ${res.status}.`);
  if (!/<(rss|feed|rdf:RDF)\b/i.test(res.text.slice(0, 2000))) throw new Error("That URL does not look like an RSS or Atom feed.");
  return parseFeed(res.text, res.url).slice(0, 50);
}
