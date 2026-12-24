import { extractTitle, htmlToText, safeFetch } from "../safe-fetch";
import { robotsAllows } from "./robots";
import { removeContacts } from "./sources/util";
import { EXCERPT_MAX, type EvidenceItem } from "./types";

export type PublicPage = { url: string; title: string; text: string; fetchedAt: Date };

/**
 * Fetches a public page politely: robots.txt first (AuraBot / *), then the SSRF-safe fetch.
 * The result is untrusted data. Throws when robots.txt disallows the page.
 */
export async function fetchPublicPage(url: string, opts: { signal?: AbortSignal; maxChars?: number } = {}): Promise<PublicPage> {
  if (!(await robotsAllows(url, opts.signal))) throw new Error("This page is disallowed by the site's robots.txt, so Aura will not fetch it.");
  const res = await safeFetch(url, { signal: opts.signal });
  if (res.status >= 400) throw new Error(`The page returned HTTP ${res.status}.`);
  const isHtml = res.contentType === "text/html";
  const max = opts.maxChars ?? 20000;
  return {
    url: res.url,
    title: isHtml ? extractTitle(res.text) : "",
    text: isHtml ? htmlToText(res.text, max) : res.text.slice(0, max).trim(),
    fetchedAt: new Date(),
  };
}

/** A public page as evidence (source "web"): verbatim text, contact data removed. */
export async function pageEvidence(url: string, opts: { signal?: AbortSignal; maxChars?: number } = {}): Promise<EvidenceItem> {
  const page = await fetchPublicPage(url, { ...opts, maxChars: opts.maxChars ?? EXCERPT_MAX * 2 });
  return {
    source: "web",
    url: page.url,
    title: page.title || page.url,
    excerpt: removeContacts(page.text).slice(0, EXCERPT_MAX),
    publishedAt: null,
    signals: {},
  };
}
