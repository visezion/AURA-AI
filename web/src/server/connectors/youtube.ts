import { connectorFetch, failResponse, healthFromError, norm } from "./http";
import { googleAccessToken, titleAndBody } from "./tokens";
import { ConnectorError, mediaKind, readWholeMedia, type HealthResult, type PersistSecrets, type PublishInput, type PublishResult, type PublishingConnector } from "./types";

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
          status: { privacyStatus: privacy, selfDeclaredMadeForKids: false },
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
