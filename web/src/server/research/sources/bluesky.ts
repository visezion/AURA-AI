import { researchFetchJson } from "../http";
import type { EvidenceItem, ResearchLogin, ResearchSource } from "../types";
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
let sessions = new Map<string, { jwt: string; expires: number }>();
export function resetBlueskySession(): void {
  sessions = new Map();
}

/** Server credentials (BLUESKY_IDENTIFIER / BLUESKY_APP_PASSWORD) win; otherwise the organization's connected account. */
function loginFor(orgLogin?: ResearchLogin): ResearchLogin | null {
  const identifier = envValue("BLUESKY_IDENTIFIER");
  const password = envValue("BLUESKY_APP_PASSWORD");
  if (identifier && password) return { identifier, password, service: PDS };
  if (orgLogin?.identifier && orgLogin.password) return orgLogin;
  return null;
}

async function accessJwt(login: ResearchLogin, service: string, signal?: AbortSignal): Promise<string> {
  const key = `${service}|${login.identifier}`;
  const cached = sessions.get(key);
  if (cached && cached.expires > Date.now()) return cached.jwt;
  const res = await researchFetchJson<{ accessJwt?: string }>(`${service}/xrpc/com.atproto.server.createSession`, {
    method: "POST",
    body: { identifier: login.identifier, password: login.password },
    signal,
  });
  if (!res.accessJwt) throw new Error("Bluesky did not return a session. Check the Bluesky handle and app password.");
  sessions.set(key, { jwt: res.accessJwt, expires: Date.now() + 60 * 60 * 1000 });
  return res.accessJwt;
}

/**
 * Bluesky post search (app.bsky.feed.searchPosts). Verified live: the public AppView refuses
 * unauthenticated search (HTTP 403), so an official app-password session is required.
 */
export const bluesky: ResearchSource = {
  id: "bluesky",
  label: "Bluesky",
  unavailableReason: (logins) =>
    loginFor(logins?.bluesky)
      ? ""
      : "Bluesky's public AppView refuses unauthenticated post search (HTTP 403). Connect a Bluesky account (Connectors) or set BLUESKY_IDENTIFIER and BLUESKY_APP_PASSWORD (a Bluesky app password) to search through an official session.",
  async search(query, opts = {}) {
    const login = loginFor(opts.login);
    if (!login) throw new Error("Bluesky search needs a connected Bluesky account or BLUESKY_IDENTIFIER and BLUESKY_APP_PASSWORD.");
    const service = (login.service || PDS).replace(/\/+$/, "");
    const limit = Math.min(Math.max(opts.limit ?? 10, 1), 25);
    const jwt = await accessJwt(login, service, opts.signal);
    const p = new URLSearchParams({ q: query, limit: String(limit), sort: "top" });
    if (opts.since) p.set("since", opts.since.toISOString());
    const data = await researchFetchJson<{ posts?: Post[] }>(`${service}/xrpc/app.bsky.feed.searchPosts?${p}`, {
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
