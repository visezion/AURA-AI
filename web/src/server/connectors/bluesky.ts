import { connectorFetch, failResponse, healthFromError, linkRanges, norm, safeBaseUrl } from "./http";
import { ConnectorError, type HealthResult, type PublishInput, type PublishResult, type PublishingConnector } from "./types";

const PUBLIC_API = "https://public.api.bsky.app";
const SERVICE = "Bluesky";
const HINT = "create a new app password and reconnect Bluesky";

type Session = { accessJwt: string; did: string; handle: string };
type PostView = { uri: string; likeCount?: number; repostCount?: number; replyCount?: number; quoteCount?: number; record?: { text?: string } };

/** at://did/app.bsky.feed.post/rkey → https://bsky.app/profile/did/post/rkey */
export function bskyWebUrl(atUri: string, handleOrDid?: string): string {
  const m = atUri.match(/^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([^/]+)$/);
  if (!m) return "";
  return `https://bsky.app/profile/${handleOrDid || m[1]}/post/${m[2]}`;
}

/** Bluesky posts as the owner with an app password (official AT Protocol session; never the main password). */
export function createBlueskyConnector(opts: { service: string; handle: string; appPassword: string }): PublishingConnector {
  const base = safeBaseUrl(opts.service || "https://bsky.social", SERVICE);
  const handle = opts.handle.trim().replace(/^@/, "");
  let session: Session | null = null;

  async function login(): Promise<Session> {
    if (session) return session;
    const res = await connectorFetch(SERVICE, new URL("/xrpc/com.atproto.server.createSession", base).toString(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifier: handle, password: opts.appPassword }),
    });
    if (!res.ok) await failResponse(SERVICE, res, HINT);
    const j = (await res.json()) as Partial<Session>;
    if (!j.accessJwt || !j.did) throw new ConnectorError("Bluesky did not return a session.", false);
    session = { accessJwt: j.accessJwt, did: j.did, handle: j.handle ?? handle };
    return session;
  }

  async function getPost(uri: string): Promise<PostView | null> {
    const res = await connectorFetch(SERVICE, `${PUBLIC_API}/xrpc/app.bsky.feed.getPosts?uris=${encodeURIComponent(uri)}`);
    if (!res.ok) await failResponse(SERVICE, res, HINT);
    const j = (await res.json()) as { posts?: PostView[] };
    return j.posts?.[0] ?? null;
  }

  return {
    capabilities: { publish: true, metrics: true, email: false },

    async check(): Promise<HealthResult> {
      try {
        const s = await login();
        return { ok: true, status: "operational", accountLabel: `@${s.handle}` };
      } catch (err) {
        return healthFromError(err);
      }
    },

    async publish(input: PublishInput, signal?: AbortSignal): Promise<PublishResult> {
      const s = await login();
      const facets = linkRanges(input.text).map((r) => ({
        index: { byteStart: r.byteStart, byteEnd: r.byteEnd },
        features: [{ $type: "app.bsky.richtext.facet#link", uri: r.uri }],
      }));
      const record: Record<string, unknown> = { $type: "app.bsky.feed.post", text: input.text, createdAt: new Date().toISOString(), langs: ["en"] };
      if (facets.length) record.facets = facets;
      const res = await connectorFetch(SERVICE, new URL("/xrpc/com.atproto.repo.createRecord", base).toString(), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${s.accessJwt}` },
        body: JSON.stringify({ repo: s.did, collection: "app.bsky.feed.post", record }),
        signal,
        sends: true,
      });
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const j = (await res.json()) as { uri?: string };
      if (!j.uri) throw new ConnectorError("Bluesky accepted the post but returned no id.", false, true);
      return { externalId: j.uri, url: bskyWebUrl(j.uri, s.handle) };
    },

    async getStatus(externalId: string) {
      const p = await getPost(externalId);
      if (!p) return { exists: false };
      return {
        exists: true,
        url: bskyWebUrl(externalId),
        metrics: { likes: p.likeCount ?? 0, reposts: p.repostCount ?? 0, replies: p.replyCount ?? 0, quotes: p.quoteCount ?? 0 },
      };
    },

    async findByIdempotency(text: string): Promise<PublishResult | null> {
      const s = await login();
      const res = await connectorFetch(SERVICE, `${PUBLIC_API}/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(s.did)}&limit=20&filter=posts_no_replies`);
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const j = (await res.json()) as { feed?: { post: PostView }[] };
      const want = norm(text);
      const hit = (j.feed ?? []).find((f) => norm(f.post.record?.text ?? "") === want);
      return hit ? { externalId: hit.post.uri, url: bskyWebUrl(hit.post.uri, s.handle) } : null;
    },
  };
}
