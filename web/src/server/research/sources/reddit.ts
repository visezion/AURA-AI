import { researchFetchJson } from "../http";
import type { EvidenceItem, ResearchSource } from "../types";
import { cleanText, envValue, num, toDate } from "./util";

type Post = { title?: string; selftext?: string; permalink?: string; score?: number; num_comments?: number; created_utc?: number; over_18?: boolean };

let token: { value: string; expires: number } | null = null;
export function resetRedditToken(): void {
  token = null;
}

const userAgent = () => envValue("REDDIT_USER_AGENT") || "server:aura-research:1.0 (marketing research bot; official Data API)";

async function accessToken(signal?: AbortSignal): Promise<string> {
  if (token && token.expires > Date.now() + 30_000) return token.value;
  const basic = Buffer.from(`${envValue("REDDIT_CLIENT_ID")}:${envValue("REDDIT_CLIENT_SECRET")}`).toString("base64");
  const res = await researchFetchJson<{ access_token?: string; expires_in?: number }>("https://www.reddit.com/api/v1/access_token", {
    method: "POST",
    headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded", "User-Agent": userAgent() },
    body: "grant_type=client_credentials",
    signal,
  });
  if (!res.access_token) throw new Error("Reddit did not return an access token. Check REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET.");
  token = { value: res.access_token, expires: Date.now() + (res.expires_in ?? 3600) * 1000 };
  return token.value;
}

/** Reddit through the official OAuth Data API only (app-only). Never scrapes reddit.com HTML. */
export const reddit: ResearchSource = {
  id: "reddit",
  label: "Reddit",
  unavailableReason: () =>
    envValue("REDDIT_CLIENT_ID") && envValue("REDDIT_CLIENT_SECRET")
      ? ""
      : "Needs REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET (a Reddit app). Reddit's Data API terms require Reddit's approval for commercial use.",
  async search(query, opts = {}) {
    if (!envValue("REDDIT_CLIENT_ID") || !envValue("REDDIT_CLIENT_SECRET")) throw new Error("Reddit credentials are not set.");
    const limit = Math.min(Math.max(opts.limit ?? 10, 1), 25);
    const bearer = await accessToken(opts.signal);
    const p = new URLSearchParams({ q: query, limit: String(limit), sort: "relevance", type: "link", raw_json: "1", ...(opts.since ? { t: "month" } : {}) });
    const data = await researchFetchJson<{ data?: { children?: { data: Post }[] } }>(`https://oauth.reddit.com/search?${p}`, {
      headers: { Authorization: `Bearer ${bearer}`, "User-Agent": userAgent() },
      signal: opts.signal,
    });
    const items: EvidenceItem[] = [];
    for (const { data: d } of data.data?.children ?? []) {
      if (!d.permalink || !d.title || d.over_18) continue;
      const published = toDate(d.created_utc, "seconds");
      if (opts.since && published && published < opts.since) continue;
      items.push({
        source: "reddit",
        url: `https://www.reddit.com${d.permalink}`,
        title: cleanText(d.title, 300),
        excerpt: cleanText(d.selftext),
        publishedAt: published,
        signals: { score: num(d.score), num_comments: num(d.num_comments) },
      });
    }
    return items;
  },
};
