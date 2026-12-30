import { connectorFetch, failResponse, healthFromError, linkRanges, mediaFailureNote, norm, toBlob } from "./http";
import { ConnectorError, mediaKind, readWholeMedia, type HealthResult, type PublishInput, type PublishMedia, type PublishResult, type PublishingConnector, type SocialComment } from "./types";

export const GRAPH = "https://graph.facebook.com/v27.0";
export const GRAPH_VIDEO = "https://graph-video.facebook.com/v27.0";
const SERVICE = "Facebook";
const HINT = "generate a new token in Graph API Explorer and reconnect Facebook";
/** Permissions the Page token needs to read and answer comments (besides publishing). */
export const FB_COMMENT_PERMISSIONS = ["pages_read_engagement", "pages_read_user_content", "pages_manage_engagement"];

type GraphComment = { id: string; from?: { id?: string; name?: string }; message?: string; created_time?: string; permalink_url?: string };

type GraphPost = {
  id: string;
  message?: string;
  permalink_url?: string;
  shares?: { count?: number };
  reactions?: { summary?: { total_count?: number } };
  comments?: { summary?: { total_count?: number } };
};

/**
 * Official token exchange (run once while connecting): short-lived user token → long-lived user token →
 * the Page's own token, which has no set expiry. The app secret and user tokens are not kept.
 */
export async function exchangeForPageToken(input: { appId: string; appSecret?: string; userToken: string; pageId?: string }): Promise<{ pageId: string; pageName: string; pageToken: string }> {
  let longLived = input.userToken;
  if (input.appSecret) {
    const q = new URLSearchParams({ grant_type: "fb_exchange_token", client_id: input.appId, client_secret: input.appSecret, fb_exchange_token: input.userToken });
    const ex = await connectorFetch(SERVICE, `${GRAPH}/oauth/access_token?${q}`);
    if (!ex.ok) await failResponse(SERVICE, ex, "check the App ID, App secret and token");
    const t = ((await ex.json()) as { access_token?: string }).access_token;
    if (!t) throw new ConnectorError("Facebook did not return a long-lived token.", false);
    longLived = t;
  } else {
    // Without the App secret the token must already be long-lived (Access Token Debugger › Extend Access Token),
    // or the Page token made from it would stop working within hours.
    const dbg = await connectorFetch(SERVICE, `${GRAPH}/debug_token?input_token=${encodeURIComponent(input.userToken)}&access_token=${encodeURIComponent(input.userToken)}`);
    if (!dbg.ok) await failResponse(SERVICE, dbg, "check the token, or paste the App secret too");
    const d = ((await dbg.json()) as { data?: { expires_at?: number; is_valid?: boolean } }).data;
    if (d?.is_valid === false) throw new ConnectorError("Facebook says this token is not valid. Generate a new one.", false);
    const exp = d?.expires_at ?? 0;
    if (exp && exp * 1000 < Date.now() + 7 * 86_400_000)
      throw new ConnectorError("This token is short-lived. Paste the App secret too, or extend the token first (Access Token Debugger › Extend Access Token) and paste the long-lived one.", false);
  }

  const acc = await connectorFetch(SERVICE, `${GRAPH}/me/accounts?fields=id,name,access_token,tasks&limit=100&access_token=${encodeURIComponent(longLived)}`);
  if (!acc.ok) await failResponse(SERVICE, acc, "add the pages_show_list permission and try again");
  const pages = ((await acc.json()) as { data?: { id: string; name: string; access_token?: string; tasks?: string[] }[] }).data ?? [];
  const wanted = input.pageId?.trim();
  const page = wanted ? pages.find((p) => p.id === wanted) : pages[0];
  if (!page) throw new ConnectorError(input.pageId ? "That Page is not among the Pages this token can manage." : "This token cannot manage any Page.", false);
  if (!page.access_token) throw new ConnectorError("Facebook returned no token for that Page (add pages_manage_posts).", false);
  if (page.tasks && !page.tasks.includes("CREATE_CONTENT")) throw new ConnectorError("You need the Create content task on that Page.", false);
  return { pageId: page.id, pageName: page.name, pageToken: page.access_token };
}

/** Publishes to a Facebook Page the owner manages (app in development mode; owner has a role on the app). */
export function createFacebookConnector(opts: { pageId: string; pageToken: string }): PublishingConnector {
  const tok = `access_token=${encodeURIComponent(opts.pageToken)}`;

  async function get(path: string): Promise<Response> {
    return connectorFetch(SERVICE, `${GRAPH}/${path}${path.includes("?") ? "&" : "?"}${tok}`);
  }

  /** Photo: POST /{page-id}/photos (multipart source); video: POST /{page-id}/videos on graph-video (single upload, small files). The upload is the post. */
  async function publishWithMedia(media: PublishMedia, text: string, signal?: AbortSignal): Promise<PublishResult> {
    const video = mediaKind(media) === "video";
    if (!/^(image\/(png|jpeg|gif|webp)|video\/mp4)$/.test(media.mime)) throw new ConnectorError(`Facebook does not accept ${media.mime}.`, false);
    const bytes = await readWholeMedia(media, video ? 100 * 1024 * 1024 : 10 * 1024 * 1024);
    const form = new FormData();
    form.append("access_token", opts.pageToken);
    form.append(video ? "description" : "message", text);
    if (!video) form.append("published", "true");
    form.append("source", toBlob(bytes, media.mime), `${media.assetId}.${media.mime.split("/")[1]}`);
    const res = await connectorFetch(SERVICE, `${video ? GRAPH_VIDEO : GRAPH}/${encodeURIComponent(opts.pageId)}/${video ? "videos" : "photos"}`, {
      method: "POST",
      body: form,
      signal,
      sends: true,
      timeoutMs: 120_000,
    });
    if (!res.ok) await failResponse(SERVICE, res, HINT);
    const j = (await res.json()) as { id?: string; post_id?: string };
    const id = video ? j.id : (j.post_id ?? j.id);
    if (!id) throw new ConnectorError("Facebook accepted the upload but returned no id.", false, true);
    let url = video ? `https://www.facebook.com/watch/?v=${id}` : `https://www.facebook.com/${id}`;
    if (!video) {
      try {
        const r = await get(`${encodeURIComponent(id)}?fields=permalink_url`);
        if (r.ok) url = ((await r.json()) as GraphPost).permalink_url ?? url;
      } catch {
        /* cosmetic */
      }
    }
    return { externalId: id, url, mediaNote: "attached" };
  }

  return {
    capabilities: { publish: true, metrics: true, email: false },

    async check(): Promise<HealthResult> {
      try {
        const res = await get(`${encodeURIComponent(opts.pageId)}?fields=id,name`);
        if (!res.ok) await failResponse(SERVICE, res, HINT);
        const p = (await res.json()) as { name?: string };
        return { ok: true, status: "operational", accountLabel: `Page “${p.name ?? opts.pageId}”` };
      } catch (err) {
        return healthFromError(err);
      }
    },

    async publish(input: PublishInput, signal?: AbortSignal): Promise<PublishResult> {
      let mediaNote: string | undefined;
      if (input.media) {
        try {
          return await publishWithMedia(input.media, input.text, signal);
        } catch (err) {
          // Only a definite refusal falls back to text; a lost answer may mean the post exists.
          if (signal?.aborted || (err instanceof ConnectorError && (err.unknownOutcome || err.retryable))) throw err;
          mediaNote = mediaFailureNote(mediaKind(input.media), err);
        }
      }
      const body = new URLSearchParams({ message: input.text, access_token: opts.pageToken });
      const firstLink = linkRanges(input.text)[0]?.uri;
      if (firstLink) body.set("link", firstLink);
      const res = await connectorFetch(SERVICE, `${GRAPH}/${encodeURIComponent(opts.pageId)}/feed`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        signal,
        sends: true,
      });
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const id = ((await res.json()) as { id?: string }).id;
      if (!id) throw new ConnectorError("Facebook accepted the post but returned no id.", false, true);
      let url = `https://www.facebook.com/${id}`;
      try {
        const r = await get(`${encodeURIComponent(id)}?fields=permalink_url`);
        if (r.ok) url = ((await r.json()) as GraphPost).permalink_url ?? url;
      } catch {
        /* the post exists; the link is cosmetic */
      }
      return { externalId: id, url, ...(mediaNote ? { mediaNote } : {}) };
    },

    async getStatus(externalId: string) {
      const res = await get(`${encodeURIComponent(externalId)}?fields=permalink_url,shares,reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0)`);
      if (res.status === 404 || res.status === 400) return { exists: false };
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const p = (await res.json()) as GraphPost;
      return {
        exists: true,
        url: p.permalink_url,
        metrics: { reactions: p.reactions?.summary?.total_count ?? 0, comments: p.comments?.summary?.total_count ?? 0, shares: p.shares?.count ?? 0 },
      };
    },

    async getAudience() {
      const res = await get(`${encodeURIComponent(opts.pageId)}?fields=name,followers_count,fan_count`);
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const p = (await res.json()) as { name?: string; followers_count?: number; fan_count?: number };
      const followers = p.followers_count ?? p.fan_count;
      if (typeof followers !== "number") throw new ConnectorError("Facebook did not report a follower count for the Page.", true);
      return { followers, account: `Page “${p.name ?? opts.pageId}”` };
    },

    /** GET /{post-id}/comments (pages_read_engagement, pages_read_user_content): top-level comments on the Page's recent posts. */
    async listComments({ posts, since, signal }) {
      const out: SocialComment[] = [];
      for (const postId of posts.slice(0, 30)) {
        signal?.throwIfAborted();
        const res = await get(`${encodeURIComponent(postId)}/comments?fields=id,from{id,name},message,created_time,permalink_url&filter=toplevel&order=reverse_chronological&limit=50`);
        if (res.status === 404) continue;
        if (!res.ok) await failResponse(SERVICE, res, HINT);
        for (const c of ((await res.json()) as { data?: GraphComment[] }).data ?? []) {
          if (!c.created_time || !c.message?.trim()) continue;
          const at = new Date(c.created_time);
          if (at < since) break;
          if (c.from?.id === opts.pageId) continue;
          out.push({ externalId: c.id, postExternalId: postId, kind: "comment", author: c.from?.name ?? "someone", text: c.message, createdAt: at, url: c.permalink_url });
        }
      }
      return out.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    },

    /** POST /{comment-id}/comments (pages_manage_engagement): replies as the Page. */
    async replyToComment(comment, text, signal) {
      const res = await connectorFetch(SERVICE, `${GRAPH}/${encodeURIComponent(comment.externalId)}/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ message: text, access_token: opts.pageToken }),
        signal,
        sends: true,
      });
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const id = ((await res.json()) as { id?: string }).id;
      if (!id) throw new ConnectorError("Facebook accepted the reply but returned no id.", false, true);
      return { externalId: id, url: `https://www.facebook.com/${id}` };
    },

    async findByIdempotency(text: string): Promise<PublishResult | null> {
      const res = await get(`${encodeURIComponent(opts.pageId)}/posts?fields=id,message,permalink_url&limit=15`);
      if (!res.ok) return null;
      const list = ((await res.json()) as { data?: GraphPost[] }).data ?? [];
      const want = norm(text);
      const hit = list.find((p) => norm(p.message ?? "") === want);
      return hit ? { externalId: hit.id, url: hit.permalink_url ?? `https://www.facebook.com/${hit.id}` } : null;
    },
  };
}
