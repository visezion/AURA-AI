import { researchFetchJson } from "../http";
import type { EvidenceItem, ResearchSource } from "../types";
import { cleanText, envValue, firstLine, num, toDate } from "./util";

type Post = {
  uri?: string;
  author?: { handle?: string };
  record?: { text?: string; createdAt?: string };
  likeCount?: number;
  repostCount?: number;
  replyCount?: number;
  quoteCount?: number;
};

const PDS = "https://bsky.social";
let session: { jwt: string; expires: number } | null = null;
export function resetBlueskySession(): void {
  session = null;
}

const hasLogin = () => Boolean(envValue("BLUESKY_IDENTIFIER") && envValue("BLUESKY_APP_PASSWORD"));

async function accessJwt(signal?: AbortSignal): Promise<string> {
  if (session && session.expires > Date.now()) return session.jwt;
  const res = await researchFetchJson<{ accessJwt?: string }>(`${PDS}/xrpc/com.atproto.server.createSession`, {
    method: "POST",
    body: { identifier: envValue("BLUESKY_IDENTIFIER"), password: envValue("BLUESKY_APP_PASSWORD") },
    signal,
  });
  if (!res.accessJwt) throw new Error("Bluesky did not return a session. Check BLUESKY_IDENTIFIER and BLUESKY_APP_PASSWORD.");
  session = { jwt: res.accessJwt, expires: Date.now() + 60 * 60 * 1000 };
  return session.jwt;
}

/**
 * Bluesky post search (app.bsky.feed.searchPosts). Verified live: the public AppView refuses
 * unauthenticated search (HTTP 403), so an official app-password session is required.
 */
export const bluesky: ResearchSource = {
  id: "bluesky",
  label: "Bluesky",
  unavailableReason: () =>
    hasLogin()
      ? ""
      : "Bluesky's public AppView refuses unauthenticated post search (HTTP 403). Needs BLUESKY_IDENTIFIER and BLUESKY_APP_PASSWORD (a Bluesky app password) to search through an official session.",
  async search(query, opts = {}) {
    if (!hasLogin()) throw new Error("Bluesky search needs BLUESKY_IDENTIFIER and BLUESKY_APP_PASSWORD.");
    const limit = Math.min(Math.max(opts.limit ?? 10, 1), 25);
    const jwt = await accessJwt(opts.signal);
    const p = new URLSearchParams({ q: query, limit: String(limit), sort: "top" });
    if (opts.since) p.set("since", opts.since.toISOString());
    const data = await researchFetchJson<{ posts?: Post[] }>(`${PDS}/xrpc/app.bsky.feed.searchPosts?${p}`, {
      headers: { Authorization: `Bearer ${jwt}` },
      signal: opts.signal,
    });
    const items: EvidenceItem[] = [];
    for (const post of data.posts ?? []) {
      const handle = post.author?.handle;
      const rkey = post.uri?.split("/").pop();
      const text = cleanText(post.record?.text);
      if (!handle || !rkey || !text) continue;
      items.push({
        source: "bluesky",
        url: `https://bsky.app/profile/${handle}/post/${rkey}`,
        title: firstLine(text, 200),
        excerpt: text,
        publishedAt: toDate(post.record?.createdAt),
        signals: { likes: num(post.likeCount), reposts: num(post.repostCount), replies: num(post.replyCount), quotes: num(post.quoteCount) },
      });
    }
    return items;
  },
};
