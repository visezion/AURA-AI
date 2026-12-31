import { connectorFetch, failResponse, healthFromError, norm } from "./http";
import { googleAccessToken, titleAndBody } from "./tokens";
import { ConnectorError, mediaKind, readWholeMedia, type HealthResult, type PersistSecrets, type PublishInput, type PublishResult, type PublishingConnector, type SocialComment } from "./types";

/**
 * YouTube Data API v3 (official). Sources: developers.google.com/youtube/v3/docs/videos/insert and
 * /guides/using_resumable_upload_protocol, /docs/channels/list, /docs/playlistItems/list. Uploads AURA's videos;
 * vertical videos up to three minutes become Shorts. Google keeps uploads from unverified API projects private until
 * the project passes its API audit, which AURA reports instead of hiding.
 */
const API = "https://www.googleapis.com/youtube/v3";
const UPLOAD = "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status";
const SERVICE = "YouTube";
const HINT = "create a new refresh token and reconnect YouTube";
/** Reading comments works with youtube.readonly; replying needs this scope on the refresh token. */
export const YT_COMMENT_SCOPE = "https://www.googleapis.com/auth/youtube.force-ssl";

type YtThread = {
  id: string;
  snippet?: { videoId?: string; totalReplyCount?: number; topLevelComment?: { id: string; snippet?: { authorDisplayName?: string; authorChannelId?: { value?: string }; textOriginal?: string; textDisplay?: string; publishedAt?: string } } };
};
export const YT_TITLE_MAX = 100;
const SHORTS_MAX_MS = 180_000;

type YtVideo = { id: string; snippet?: { title?: string }; status?: { privacyStatus?: string; uploadStatus?: string }; statistics?: Record<string, string> };

/** Title (no angle brackets, at most 100 characters) and description, with #Shorts for vertical short videos. */
export function youtubeMeta(text: string, short: boolean): { title: string; description: string } {
  const { title, body } = titleAndBody(text.replace(/[<>]/g, ""), YT_TITLE_MAX);
  let description = body.slice(0, 4900);
  if (short && !/#shorts\b/i.test(`${title} ${description}`)) description = `${description}\n\n#Shorts`.trim();
  return { title: title || "Video", description };
}

export function createYouTubeConnector(opts: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  accessToken?: string;
  expiresAt?: string;
  privacy?: "public" | "unlisted";
  categoryId?: string;
  persist?: PersistSecrets;
}): PublishingConnector {
  const token = googleAccessToken(SERVICE, HINT, opts);
  const auth = async () => ({ Authorization: `Bearer ${await token()}` });

  async function channel(): Promise<{ id: string; title: string; uploads?: string; subscribers?: number; videos?: number }> {
    const res = await connectorFetch(SERVICE, `${API}/channels?part=snippet,statistics,contentDetails&mine=true`, { headers: await auth() });
    if (!res.ok) await failResponse(SERVICE, res, HINT);
    const c = ((await res.json()) as {
      items?: { id: string; snippet?: { title?: string }; statistics?: { subscriberCount?: string; hiddenSubscriberCount?: boolean; videoCount?: string }; contentDetails?: { relatedPlaylists?: { uploads?: string } } }[];
    }).items?.[0];
    if (!c) throw new ConnectorError("This Google account has no YouTube channel.", false);
    return {
      id: c.id,
      title: c.snippet?.title ?? c.id,
      uploads: c.contentDetails?.relatedPlaylists?.uploads,
      subscribers: c.statistics?.hiddenSubscriberCount ? undefined : Number(c.statistics?.subscriberCount ?? NaN),
      videos: Number(c.statistics?.videoCount ?? NaN),
    };
  }

  return {
    capabilities: { publish: true, metrics: true, email: false },

    async check(): Promise<HealthResult> {
      try {
        const c = await channel();
        return { ok: true, status: "operational", accountLabel: `Channel “${c.title}”` };
      } catch (err) {
        return healthFromError(err);
      }
    },

    async publish(input: PublishInput, signal?: AbortSignal): Promise<PublishResult> {
      const media = input.media;
      if (!media || mediaKind(media) !== "video") throw new ConnectorError("YouTube needs a video with every post.", false);
      const bytes = await readWholeMedia(media, 256 * 1024 * 1024);
      const vertical = !!media.width && !!media.height && media.height > media.width;
      const short = vertical && (!media.durationMs || media.durationMs <= SHORTS_MAX_MS);
      const meta = youtubeMeta(input.text, short);
      const privacy = opts.privacy ?? "public";
      const start = await connectorFetch(SERVICE, UPLOAD, {
        method: "POST",
        headers: {
          ...(await auth()),
          "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Length": String(bytes.length),
          "X-Upload-Content-Type": media.mime,
        },
        body: JSON.stringify({
          // 25 = News & Politics for news Shorts; otherwise the connection's category (28 = Science & Technology).
          snippet: { title: meta.title, description: meta.description, categoryId: input.category === "news" ? "25" : opts.categoryId || "28" },
          // AI-generated footage or pictures are disclosed as altered or synthetic content.
          status: { privacyStatus: privacy, selfDeclaredMadeForKids: false, ...(media.synthetic ? { containsSyntheticMedia: true } : {}) },
        }),
        signal,
      });
      if (!start.ok) await failResponse(SERVICE, start, HINT);
      const location = start.headers.get("location");
      if (!location?.startsWith("https://")) throw new ConnectorError("YouTube did not return an upload address.", false);
      const up = await connectorFetch(SERVICE, location, { method: "PUT", headers: { "Content-Type": media.mime }, body: bytes, sends: true, signal, timeoutMs: 600_000 });
      if (!up.ok) await failResponse(SERVICE, up, HINT);
      const v = (await up.json()) as YtVideo;
      if (!v.id) throw new ConnectorError("YouTube accepted the upload but returned no id.", false, true);
      const url = short ? `https://www.youtube.com/shorts/${v.id}` : `https://www.youtube.com/watch?v=${v.id}`;
      const forcedPrivate = v.status?.privacyStatus === "private";
      return {
        externalId: v.id,
        url,
        mediaNote: forcedPrivate
          ? "attached, but YouTube kept it private: Google locks uploads from unverified API projects to private until the project passes YouTube's API audit"
          : "attached",
      };
    },

    async getStatus(externalId: string) {
      const res = await connectorFetch(SERVICE, `${API}/videos?part=statistics,status&id=${encodeURIComponent(externalId)}`, { headers: await auth() });
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const v = ((await res.json()) as { items?: YtVideo[] }).items?.[0];
      if (!v) return { exists: false };
      const n = (k: string) => Number(v.statistics?.[k] ?? 0) || 0;
      return { exists: true, url: `https://www.youtube.com/watch?v=${v.id}`, metrics: { views: n("viewCount"), likes: n("likeCount"), comments: n("commentCount") } };
    },

    async getAudience() {
      const c = await channel();
      if (c.subscribers == null || Number.isNaN(c.subscribers)) throw new ConnectorError("The channel hides its subscriber count.", false);
      return { followers: c.subscribers, posts: Number.isNaN(c.videos) ? undefined : c.videos, account: `Channel “${c.title}”` };
    },

    /** commentThreads.list (1 quota unit): the newest top-level comments on all the channel's videos. */
    async listComments({ since, signal }) {
      const c = await channel();
      const res = await connectorFetch(SERVICE, `${API}/commentThreads?part=snippet&allThreadsRelatedToChannelId=${encodeURIComponent(c.id)}&order=time&maxResults=50&textFormat=plainText`, { headers: await auth(), signal });
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const out: SocialComment[] = [];
      for (const t of ((await res.json()) as { items?: YtThread[] }).items ?? []) {
        const top = t.snippet?.topLevelComment;
        const sn = top?.snippet;
        if (!top || !sn?.publishedAt) continue;
        const at = new Date(sn.publishedAt);
        if (at < since) continue;
        if (sn.authorChannelId?.value === c.id) continue;
        const videoId = t.snippet?.videoId ?? "";
        out.push({
          externalId: top.id,
          postExternalId: videoId,
          kind: "comment",
          author: sn.authorDisplayName ?? "someone",
          text: sn.textOriginal ?? sn.textDisplay ?? "",
          createdAt: at,
          url: videoId ? `https://www.youtube.com/watch?v=${videoId}&lc=${top.id}` : undefined,
        });
      }
      return out;
    },

    /** comments.insert (50 quota units): a reply under a top-level comment. Needs the youtube.force-ssl scope. */
    async replyToComment(comment, text, signal) {
      const res = await connectorFetch(SERVICE, `${API}/comments?part=snippet`, {
        method: "POST",
        headers: { ...(await auth()), "Content-Type": "application/json" },
        body: JSON.stringify({ snippet: { parentId: comment.externalId, textOriginal: text } }),
        signal,
        sends: true,
      });
      if (res.status === 403) {
        const body = await res.text().catch(() => "");
        if (/insufficient|scope|permission/i.test(body)) throw new ConnectorError(`YouTube refused the reply: the connection lacks permission to manage comments. Create a new refresh token with the scope ${YT_COMMENT_SCOPE} and reconnect YouTube.`, false);
        throw new ConnectorError(`YouTube refused the reply (${body.slice(0, 200) || "forbidden"}).`, false);
      }
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const j = (await res.json()) as { id?: string };
      if (!j.id) throw new ConnectorError("YouTube accepted the reply but returned no id.", false, true);
      return { externalId: j.id, url: comment.postExternalId ? `https://www.youtube.com/watch?v=${comment.postExternalId}&lc=${j.id}` : undefined };
    },

    async findByIdempotency(text: string): Promise<PublishResult | null> {
      const c = await channel();
      if (!c.uploads) return null;
      const res = await connectorFetch(SERVICE, `${API}/playlistItems?part=snippet&maxResults=10&playlistId=${encodeURIComponent(c.uploads)}`, { headers: await auth() });
      if (!res.ok) return null;
      const want = norm(youtubeMeta(text, false).title);
      const hit = (((await res.json()) as { items?: { snippet?: { title?: string; resourceId?: { videoId?: string } } }[] }).items ?? []).find((i) => norm(i.snippet?.title ?? "") === want);
      const id = hit?.snippet?.resourceId?.videoId;
      return id ? { externalId: id, url: `https://www.youtube.com/watch?v=${id}` } : null;
    },
  };
}
