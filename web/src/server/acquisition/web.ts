import { htmlToText, safeFetch } from "../safe-fetch";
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
