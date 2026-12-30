import { connectorFetch, failResponse, healthFromError, linkRanges, mediaFailureNote, norm, safeBaseUrl } from "./http";
import { ConnectorError, mediaKind, readWholeMedia, type HealthResult, type PublishMedia, type PublishInput, type PublishResult, type PublishingConnector, type SocialComment } from "./types";

const PUBLIC_API = "https://public.api.bsky.app";
const SERVICE = "Bluesky";
/** app.bsky.embed.images: each image blob must be under 1,000,000 bytes. */
export const BSKY_MAX_IMAGE_BYTES = 1_000_000;
const HINT = "create a new app password and reconnect Bluesky";

type Session = { accessJwt: string; did: string; handle: string };
type StrongRef = { uri: string; cid: string };
type Notification = {
  uri: string;
  cid: string;
  reason: string;
  indexedAt: string;
  author: { did: string; handle: string; displayName?: string };
  record?: { text?: string; createdAt?: string; reply?: { root?: StrongRef; parent?: StrongRef } };
};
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

  /** com.atproto.repo.uploadBlob (raw bytes + Content-Type) -> app.bsky.embed.images with alt text. Images only. */
  async function imageEmbed(s: Session, media: PublishMedia, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (mediaKind(media) !== "image") throw new ConnectorError("Bluesky video needs a separate video service, so only images are attached.", false);
    if (!/^image\/(png|jpeg|webp|gif)$/.test(media.mime)) throw new ConnectorError(`Bluesky does not accept ${media.mime} images.`, false);
    const bytes = await readWholeMedia(media, BSKY_MAX_IMAGE_BYTES);
    const res = await connectorFetch(SERVICE, new URL("/xrpc/com.atproto.repo.uploadBlob", base).toString(), {
      method: "POST",
      headers: { "Content-Type": media.mime, Authorization: `Bearer ${s.accessJwt}` },
      body: bytes,
      signal,
      timeoutMs: 60_000,
    });
    if (!res.ok) await failResponse(SERVICE, res, HINT);
    const j = (await res.json()) as { blob?: unknown };
    if (!j.blob) throw new ConnectorError("Bluesky returned no blob for the image.", false);
    const image: Record<string, unknown> = { alt: (media.alt ?? "").slice(0, 1000), image: j.blob };
    if (media.width && media.height) image.aspectRatio = { width: media.width, height: media.height };
    return { $type: "app.bsky.embed.images", images: [image] };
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
      let mediaNote: string | undefined;
      if (input.media) {
        try {
          record.embed = await imageEmbed(s, input.media, signal);
          mediaNote = "attached";
        } catch (err) {
          if (signal?.aborted) throw err;
          mediaNote = mediaFailureNote(mediaKind(input.media), err);
        }
      }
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
      return { externalId: j.uri, url: bskyWebUrl(j.uri, s.handle), ...(mediaNote ? { mediaNote } : {}) };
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

    async getAudience() {
      const res = await connectorFetch(SERVICE, `${PUBLIC_API}/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(handle)}`);
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const p = (await res.json()) as { handle?: string; followersCount?: number; followsCount?: number; postsCount?: number };
      if (typeof p.followersCount !== "number") throw new ConnectorError("Bluesky did not report a follower count.", true);
      return { followers: p.followersCount, following: p.followsCount, posts: p.postsCount, account: `@${p.handle ?? handle}` };
    },

    /** app.bsky.notification.listNotifications: replies to the account's posts and mentions of it. */
    async listComments({ since, signal }) {
      const s = await login();
      const res = await connectorFetch(SERVICE, new URL("/xrpc/app.bsky.notification.listNotifications?limit=50", base).toString(), { headers: { Authorization: `Bearer ${s.accessJwt}` }, signal });
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const out: SocialComment[] = [];
      for (const n of ((await res.json()) as { notifications?: Notification[] }).notifications ?? []) {
        if ((n.reason !== "reply" && n.reason !== "mention") || n.author.did === s.did || !n.record?.text?.trim()) continue;
        const at = new Date(n.record.createdAt ?? n.indexedAt);
        if (Number.isNaN(at.getTime()) || at < since) continue;
        const root = n.record.reply?.root ?? { uri: n.uri, cid: n.cid };
        out.push({
          externalId: n.uri,
          postExternalId: n.reason === "reply" ? (n.record.reply?.parent?.uri ?? root.uri) : "",
          kind: n.reason === "reply" ? "reply" : "mention",
          author: `@${n.author.handle}`,
          text: n.record.text,
          createdAt: at,
          url: bskyWebUrl(n.uri, n.author.handle),
          meta: { cid: n.cid, rootUri: root.uri, rootCid: root.cid },
        });
      }
      return out;
    },

    /** A post whose reply points at the comment (parent) and its thread's first post (root). */
    async replyToComment(comment, text, signal) {
      const s = await login();
      const cid = comment.meta?.cid;
      if (!cid) throw new ConnectorError("Bluesky needs the post's cid to reply.", false);
      const parent = { uri: comment.externalId, cid };
      const root = comment.meta?.rootUri && comment.meta.rootCid ? { uri: comment.meta.rootUri, cid: comment.meta.rootCid } : parent;
      const facets = linkRanges(text).map((r) => ({ index: { byteStart: r.byteStart, byteEnd: r.byteEnd }, features: [{ $type: "app.bsky.richtext.facet#link", uri: r.uri }] }));
      const record: Record<string, unknown> = { $type: "app.bsky.feed.post", text, createdAt: new Date().toISOString(), langs: ["en"], reply: { root, parent } };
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
      if (!j.uri) throw new ConnectorError("Bluesky accepted the reply but returned no id.", false, true);
      return { externalId: j.uri, url: bskyWebUrl(j.uri, s.handle) };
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
