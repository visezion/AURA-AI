import { htmlToText, safeFetch, safeFetchBytes } from "../safe-fetch";
import { robotsAllows } from "../research/robots";

export type SitePage = { url: string; html: string; text: string; fetchedAt: Date };

/**
 * One public page of an organisation's own website: robots.txt first (AuraBot / *), then the SSRF-safe
 * fetch. Returns null when disallowed or unreachable. The content is untrusted data.
 */
export async function fetchSitePage(url: string, signal?: AbortSignal): Promise<SitePage | null> {
  try {
    if (!(await robotsAllows(url, signal))) return null;
    const res = await safeFetch(url, { signal });
    if (res.status >= 400 || res.contentType !== "text/html") return null;
    return { url: res.url, html: res.text, text: htmlToText(res.text, 12000), fetchedAt: new Date() };
  } catch {
    return null;
  }
}

const SITEMAP_TYPES = ["application/xml", "text/xml", "text/plain"];
const decodeXml = (s: string) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");

/**
 * Page addresses listed in the organisation's sitemap (/sitemap.xml; robots.txt respected, same address checks as
 * every other fetch). A sitemap index is followed into at most three of its sitemaps. Empty on any failure.
 */
export async function fetchSitemapUrls(origin: string, signal?: AbortSignal, limit = 3000): Promise<string[]> {
  const urls: string[] = [];
  const queue = [`${origin.replace(/\/+$/, "")}/sitemap.xml`];
  const sameOrigin = (u: string) => {
    try {
      return new URL(u).origin === new URL(origin).origin;
    } catch {
      return false;
    }
  };
  for (let fetched = 0; queue.length && fetched < 4 && urls.length < limit; fetched++) {
    const url = queue.shift()!;
    try {
      if (!(await robotsAllows(url, signal))) continue;
      const res = await safeFetchBytes(url, { types: SITEMAP_TYPES, maxBytes: 3_000_000, accept: "application/xml,text/xml;q=0.9,*/*;q=0.1", signal });
      const xml = new TextDecoder().decode(res.bytes);
      const locs = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => decodeXml(m[1]!)).filter(sameOrigin);
      if (/<sitemapindex[\s>]/i.test(xml)) {
        for (const l of locs) if (queue.length < 3) queue.push(l);
        continue;
      }
      for (const l of locs) {
        if (urls.length >= limit) break;
        urls.push(l);
      }
    } catch {
      // unreachable, refused or not a sitemap: research continues with the links on the pages it read
    }
  }
  return urls;
}
