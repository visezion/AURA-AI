import { connectorFetch, failResponse, healthFromError, norm } from "./http";
import { metaLongLivedToken, sleep } from "./tokens";
import { ConnectorError, mediaKind, readWholeMedia, type HealthResult, type PersistSecrets, type PublishInput, type PublishMedia, type PublishResult, type PublishingConnector, type SocialComment } from "./types";

/**
 * Instagram API with Instagram Login (official; professional accounts). Sources: developers.facebook.com/docs/
 * instagram-platform/instagram-api-with-instagram-login/content-publishing (containers, media_publish, resumable
 * Reels upload to rupload.facebook.com), /reference/refresh_access_token. Every post needs a picture or a video:
 * videos are uploaded from AURA's storage as Reels; pictures can only be given by public URL.
 *
 * The same publishing API also runs through Facebook Login (/docs/instagram-platform/instagram-api-with-facebook-login):
 * the Instagram account is linked to a Facebook Page and AURA calls graph.facebook.com with that Page's token, which
 * has no set expiry. Use it when Meta will not create the business portfolio the Instagram Login setup needs.
 */
export const IG_VERSION = "v27.0";
const API = `https://graph.instagram.com/${IG_VERSION}`;
const FB_API = `https://graph.facebook.com/${IG_VERSION}`;
const RUPLOAD = `https://rupload.facebook.com/ig-api-upload/${IG_VERSION}`;
const SERVICE = "Instagram";
const HINT = "generate a new Instagram token in your Meta app and reconnect Instagram";
export const IG_CAPTION_MAX = 2200;
const STATUS_POLLS = 40;
const POLL_MS = 3000;

type IgComment = { id: string; text?: string; username?: string; timestamp?: string; from?: { id?: string; username?: string } };
type IgMedia = { id: string; caption?: string; permalink?: string; like_count?: number; comments_count?: number };

/** Instagram allows 30 hashtags and 2,200 characters per caption. */
export function igCaption(text: string): string {
  let tags = 0;
  const t = text.replace(/#[\p{L}\p{N}_]+/gu, (m) => (++tags > 30 ? "" : m)).trim();
  return t.length <= IG_CAPTION_MAX ? t : `${t.slice(0, IG_CAPTION_MAX - 1).trimEnd()}…`;
}

/**
 * Finds the Instagram professional account linked to a Facebook Page (Facebook Login route). Needs a Page token
 * with instagram_basic; throws with what to do when no account is linked.
 */
export async function linkedInstagramAccount(pageId: string, pageToken: string): Promise<{ igUserId: string; username: string }> {
  const res = await connectorFetch(SERVICE, `${FB_API}/${encodeURIComponent(pageId)}?fields=instagram_business_account{id,username}&access_token=${encodeURIComponent(pageToken)}`);
  if (!res.ok) await failResponse(SERVICE, res, "add the instagram_basic and instagram_content_publish permissions to the token and try again");
  const acct = ((await res.json()) as { instagram_business_account?: { id?: string; username?: string } }).instagram_business_account;
  if (!acct?.id) {
    throw new ConnectorError("No Instagram account is linked to that Facebook Page. In the Page's settings open Linked accounts › Instagram, connect your professional account, then try again.", false);
  }
  return { igUserId: acct.id, username: acct.username ?? "" };
}

export function createInstagramConnector(opts: {
  accessToken: string;
  refreshedAt?: string;
  persist?: PersistSecrets;
  sleepMs?: number;
  /** Facebook Login route: accessToken is the linked Page's token and igUserId the Instagram account id. */
  via?: "facebook";
  igUserId?: string;
}): PublishingConnector {
  const viaFacebook = opts.via === "facebook";
  const api = viaFacebook ? FB_API : API;
  const hint = viaFacebook ? "generate a new token in Graph API Explorer and reconnect Instagram" : HINT;
  const token = viaFacebook
    ? async () => opts.accessToken
    : metaLongLivedToken(SERVICE, (t) => `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(t)}`, opts);
  const pause = opts.sleepMs ?? POLL_MS;
  let userId = viaFacebook ? (opts.igUserId ?? "") : "";

  async function call(path: string, init: { method?: string; form?: Record<string, string>; sends?: boolean; signal?: AbortSignal } = {}): Promise<Response> {
    const t = await token();
    const url = `${api}/${path}`;
    if (init.form) {
      return connectorFetch(SERVICE, url, {
        method: init.method ?? "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...init.form, access_token: t }),
        sends: init.sends,
        signal: init.signal,
      });
    }
    return connectorFetch(SERVICE, `${url}${url.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(t)}`, { method: init.method, signal: init.signal });
  }

  async function me(): Promise<{ user_id?: string; id?: string; username?: string; followers_count?: number; follows_count?: number; media_count?: number }> {
    if (viaFacebook) {
      if (!userId) throw new ConnectorError("The Instagram account id is missing; reconnect Instagram.", false);
      const res = await call(`${encodeURIComponent(userId)}?fields=id,username,followers_count,follows_count,media_count`);
      if (!res.ok) await failResponse(SERVICE, res, hint);
      return (await res.json()) as { id?: string; username?: string; followers_count?: number; follows_count?: number; media_count?: number };
    }
    const res = await call("me?fields=user_id,username,followers_count,follows_count,media_count");
    if (!res.ok) await failResponse(SERVICE, res, hint);
    const j = (await res.json()) as { user_id?: string; id?: string; username?: string };
    userId = String(j.user_id ?? j.id ?? "");
    return j;
  }

  async function igUser(): Promise<string> {
    if (!userId) await me();
    if (!userId) throw new ConnectorError("Instagram did not return the account id.", false);
    return userId;
  }

  /** Waits until a container is ready to publish (videos are processed by Instagram first). */
  async function waitReady(containerId: string, signal?: AbortSignal): Promise<void> {
    for (let i = 0; i < STATUS_POLLS; i++) {
      const res = await call(`${encodeURIComponent(containerId)}?fields=status_code,status`, { signal });
      if (!res.ok) await failResponse(SERVICE, res, hint);
      const j = (await res.json()) as { status_code?: string; status?: string };
      if (j.status_code === "FINISHED" || j.status_code === "PUBLISHED") return;
      if (j.status_code === "ERROR" || j.status_code === "EXPIRED") throw new ConnectorError(`Instagram could not process the media: ${j.status ?? j.status_code}.`, false);
      await sleep(pause);
    }
    throw new ConnectorError("Instagram is still processing the video; AURA will try again later.", true);
  }

  async function videoContainer(media: PublishMedia, caption: string, signal?: AbortSignal): Promise<string> {
    if (media.mime !== "video/mp4" && media.mime !== "video/quicktime") throw new ConnectorError(`Instagram Reels need an MP4 or MOV video, not ${media.mime}.`, false);
    const bytes = await readWholeMedia(media, 300 * 1024 * 1024);
    const res = await call(`${await igUser()}/media`, { form: { media_type: "REELS", upload_type: "resumable", caption, share_to_feed: "true" }, signal });
    if (!res.ok) await failResponse(SERVICE, res, hint);
    const id = ((await res.json()) as { id?: string }).id;
    if (!id) throw new ConnectorError("Instagram did not create an upload container.", false);
    const up = await connectorFetch(SERVICE, `${RUPLOAD}/${encodeURIComponent(id)}`, {
      method: "POST",
      headers: { Authorization: `OAuth ${await token()}`, offset: "0", file_size: String(bytes.length), "Content-Type": "application/octet-stream" },
      body: bytes,
      signal,
      timeoutMs: 300_000,
    });
    if (!up.ok) await failResponse(SERVICE, up, hint);
    return id;
  }

  async function imageContainer(media: PublishMedia, caption: string, signal?: AbortSignal): Promise<string> {
    if (!/^image\/(jpeg|png)$/.test(media.mime)) throw new ConnectorError(`Instagram accepts JPEG or PNG pictures, not ${media.mime}.`, false);
    if (!media.publicUrl) {
      throw new ConnectorError(
        "Instagram only takes pictures from a public web address, and AURA has none yet (set AURA_PUBLIC_URL to a public https address). Videos work without one.",
        false,
      );
    }
    const form: Record<string, string> = { image_url: media.publicUrl, caption };
    if (media.alt) form.alt_text = media.alt.slice(0, 1000);
    const res = await call(`${await igUser()}/media`, { form, signal });
    if (!res.ok) await failResponse(SERVICE, res, hint);
    const id = ((await res.json()) as { id?: string }).id;
    if (!id) throw new ConnectorError("Instagram did not create a media container.", false);
    return id;
  }

  async function permalink(id: string): Promise<string> {
    try {
      const r = await call(`${encodeURIComponent(id)}?fields=permalink`);
      if (r.ok) return ((await r.json()) as IgMedia).permalink ?? "";
    } catch {
      /* cosmetic */
    }
    return "";
  }

  return {
    capabilities: { publish: true, metrics: true, email: false },

    async check(): Promise<HealthResult> {
      try {
        const j = await me();
        return { ok: true, status: "operational", accountLabel: `@${j.username ?? userId}` };
      } catch (err) {
        return healthFromError(err);
      }
    },

    async publish(input: PublishInput, signal?: AbortSignal): Promise<PublishResult> {
      if (!input.media) throw new ConnectorError("Instagram needs a picture or a video with every post.", false);
      const caption = igCaption(input.text);
      const container = mediaKind(input.media) === "video" ? await videoContainer(input.media, caption, signal) : await imageContainer(input.media, caption, signal);
      await waitReady(container, signal);
      const res = await call(`${await igUser()}/media_publish`, { form: { creation_id: container }, sends: true, signal });
      if (!res.ok) await failResponse(SERVICE, res, hint);
      const id = ((await res.json()) as { id?: string }).id;
      if (!id) throw new ConnectorError("Instagram accepted the post but returned no id.", false, true);
      return { externalId: id, url: (await permalink(id)) || "https://www.instagram.com/", mediaNote: "attached" };
    },

    async getStatus(externalId: string) {
      const res = await call(`${encodeURIComponent(externalId)}?fields=permalink,like_count,comments_count`);
      if (res.status === 400 || res.status === 404) return { exists: false };
      if (!res.ok) await failResponse(SERVICE, res, hint);
      const m = (await res.json()) as IgMedia;
      return { exists: true, url: m.permalink, metrics: { likes: m.like_count ?? 0, comments: m.comments_count ?? 0 } };
    },

    async getAudience() {
      const j = await me();
      if (typeof j.followers_count !== "number") throw new ConnectorError("Instagram did not report a follower count.", true);
      return { followers: j.followers_count, following: j.follows_count, posts: j.media_count, account: `@${j.username ?? userId}` };
    },

    /** GET /{media-id}/comments (instagram_manage_comments): comments on the account's recent posts. */
    async listComments({ posts, since, signal }) {
      const mine = (await me()).username ?? "";
      const out: SocialComment[] = [];
      for (const mediaId of posts.slice(0, 30)) {
        signal?.throwIfAborted();
        const res = await call(`${encodeURIComponent(mediaId)}/comments?fields=id,text,username,timestamp&limit=50`, { signal });
        if (res.status === 404) continue;
        if (!res.ok) await failResponse(SERVICE, res, hint);
        for (const c of ((await res.json()) as { data?: IgComment[] }).data ?? []) {
          const who = c.username ?? c.from?.username ?? "";
          if (!c.timestamp || !c.text?.trim() || (mine && who === mine)) continue;
          const at = new Date(c.timestamp);
          if (at < since) continue;
          out.push({ externalId: c.id, postExternalId: mediaId, kind: "comment", author: who ? `@${who}` : "someone", text: c.text, createdAt: at });
        }
      }
      return out.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    },

    /** POST /{comment-id}/replies (instagram_manage_comments). */
    async replyToComment(comment, text, signal) {
      const res = await call(`${encodeURIComponent(comment.externalId)}/replies`, { form: { message: text }, sends: true, signal });
      if (!res.ok) await failResponse(SERVICE, res, hint);
      const id = ((await res.json()) as { id?: string }).id;
      if (!id) throw new ConnectorError("Instagram accepted the reply but returned no id.", false, true);
      return { externalId: id };
    },

    async findByIdempotency(text: string): Promise<PublishResult | null> {
      const res = await call(`${await igUser()}/media?fields=id,caption,permalink&limit=10`);
      if (!res.ok) return null;
      const want = norm(igCaption(text));
      const hit = (((await res.json()) as { data?: IgMedia[] }).data ?? []).find((m) => norm(m.caption ?? "") === want);
      return hit ? { externalId: hit.id, url: hit.permalink ?? "https://www.instagram.com/" } : null;
    },
  };
}
