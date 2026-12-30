import { connectorFetch, failResponse, healthFromError } from "./http";
import { ConnectorError, type HealthResult, type PersistSecrets, type PublishInput, type PublishMedia, type PublishResult, type PublishingConnector } from "./types";

/**
 * TikTok Content Posting API (official, OAuth 2.0 user token). Sources:
 * developers.tiktok.com/doc/login-kit-web, /doc/oauth-get-a-user-access-token, /doc/oauth-refresh-a-user-access-token,
 * /doc/content-posting-api-reference-upload-video (inbox), /doc/content-posting-api-reference-direct-post,
 * /doc/content-posting-api-reference-query-creator-info, /doc/content-posting-api-reference-get-video-status,
 * /doc/content-posting-api-reference-send-video-file (chunk rules).
 */
const API = "https://open.tiktokapis.com";
export const TIKTOK_AUTHORIZE_URL = "https://www.tiktok.com/v2/auth/authorize/";
export const TIKTOK_TOKEN_URL = `${API}/v2/oauth/token/`;
const SERVICE = "TikTok";
const HINT = "press Reconnect on the TikTok connection";

export type TikTokMode = "inbox" | "direct";

/** Inbox needs video.upload; direct posting also needs video.publish (which TikTok only grants to apps with the Direct Post product). */
export const tiktokScopes = (mode: TikTokMode): string[] => (mode === "direct" ? ["user.info.basic", "video.upload", "video.publish"] : ["user.info.basic", "video.upload"]);

/** Caption limit for direct posts: 2,200 UTF-16 code units. */
export const TIKTOK_CAPTION_MAX = 2200;
/** Chunks must be 5-64 MB (the last may be bigger, up to 128 MB); anything up to this size is sent whole. */
export const CHUNK_BYTES = 10_000_000;
const MAX_CHUNKS = 1000;

export function truncateCaption(text: string, max = TIKTOK_CAPTION_MAX): string {
  const t = text.trim();
  if (t.length <= max) return t;
  let out = "";
  for (const ch of t) {
    if (out.length + ch.length > max - 1) break;
    out += ch;
  }
  return `${out.trimEnd()}…`;
}

/** Chunk plan from the docs: total_chunk_count = floor(size / chunk_size); trailing bytes go into the last chunk. */
export function planChunks(size: number): { chunkSize: number; count: number } {
  if (!Number.isInteger(size) || size <= 0) throw new ConnectorError("The video file is empty.", false);
  if (size <= CHUNK_BYTES) return { chunkSize: size, count: 1 };
  const count = Math.floor(size / CHUNK_BYTES);
  if (count > MAX_CHUNKS) throw new ConnectorError("The video is too large for TikTok's API.", false);
  return { chunkSize: CHUNK_BYTES, count };
}

export type TikTokSecrets = { clientSecret: string; accessToken: string; refreshToken?: string; expiresAt?: string; refreshExpiresAt?: string };

type ApiError = { code?: string; message?: string; log_id?: string };
type Envelope<T> = { data?: T; error?: ApiError };

const PRIVATE_ONLY_HELP = "TikTok only lets apps that passed its Content Posting API audit post publicly; until then posts must be private, and the account may need to be private too.";

/** Turns TikTok's error.code (which can arrive with HTTP 200) into an honest ConnectorError. */
function apiError(error: ApiError | undefined, fallbackStatus?: number): ConnectorError {
  const code = error?.code ?? "unknown";
  const msg = `${error?.message ? `${error.message.slice(0, 200)} ` : ""}(${code})`;
  switch (code) {
    case "access_token_invalid":
    case "scope_not_authorized":
      return new ConnectorError(`TikTok rejected the credentials or scope — ${HINT}. ${msg}`, false);
    case "unaudited_client_can_only_post_to_private_accounts":
      return new ConnectorError(`TikTok refused: ${PRIVATE_ONLY_HELP} ${msg}`, false);
    case "privacy_level_option_mismatch":
    case "url_ownership_unverified":
    case "invalid_param":
    case "spam_risk_user_banned_from_posting":
      return new ConnectorError(`TikTok refused: ${msg}`, false);
    case "spam_risk_too_many_posts":
    case "reached_active_user_cap":
    case "rate_limit_exceeded":
      return new ConnectorError(`TikTok limit reached, try later. ${msg}`, true);
    default:
      return new ConnectorError(`TikTok returned an error: ${msg}${fallbackStatus ? ` (HTTP ${fallbackStatus})` : ""}`, false);
  }
}

const sleepFor = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function createTikTokConnector(opts: {
  clientKey: string;
  secrets: TikTokSecrets;
  mode: TikTokMode;
  /** The owner says TikTok audited the app, so a public privacy level may be used. Otherwise posts stay SELF_ONLY. */
  audited: boolean;
  persist?: PersistSecrets;
  /** Status polling: attempts and delays (overridable in tests). */
  poll?: { attempts: number; delayMs: number };
  sleep?: (ms: number) => Promise<void>;
}): PublishingConnector {
  let secrets = { ...opts.secrets };
  // TikTok often takes more than half a minute to process a video before it reaches the inbox or profile; about two
  // minutes of polling stays well inside the five-minute job timeout.
  const poll = opts.poll ?? { attempts: 24, delayMs: 5000 };
  const sleep = opts.sleep ?? sleepFor;

  async function token(signal?: AbortSignal): Promise<string> {
    const exp = secrets.expiresAt ? Date.parse(secrets.expiresAt) : NaN;
    if (Number.isFinite(exp) && exp - Date.now() > 60_000) return secrets.accessToken;
    if (!secrets.refreshToken) {
      if (Number.isFinite(exp)) throw new ConnectorError(`TikTok access expired — ${HINT}.`, false);
      return secrets.accessToken;
    }
    const res = await connectorFetch(SERVICE, TIKTOK_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_key: opts.clientKey, client_secret: secrets.clientSecret, grant_type: "refresh_token", refresh_token: secrets.refreshToken }),
      signal,
    });
    if (!res.ok) await failResponse(SERVICE, res, HINT);
    const j = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number; refresh_expires_in?: number; error?: string; error_description?: string };
    if (!j.access_token) throw new ConnectorError(`TikTok did not return a new access token (${j.error_description ?? j.error ?? "unknown"}) — ${HINT}.`, false);
    // The refresh token rotates: the old one stops working, so the new one must be saved.
    secrets = {
      ...secrets,
      accessToken: j.access_token,
      refreshToken: j.refresh_token ?? secrets.refreshToken,
      expiresAt: new Date(Date.now() + (j.expires_in ?? 7200) * 1000).toISOString(),
      ...(j.refresh_expires_in ? { refreshExpiresAt: new Date(Date.now() + j.refresh_expires_in * 1000).toISOString() } : {}),
    };
    await opts.persist?.(secrets as unknown as Record<string, string>);
    return secrets.accessToken;
  }

  async function api<T>(path: string, init: { method?: string; body?: unknown; sends?: boolean; signal?: AbortSignal }): Promise<T> {
    const res = await connectorFetch(SERVICE, `${API}${path}`, {
      method: init.method ?? "POST",
      headers: { Authorization: `Bearer ${await token(init.signal)}`, "Content-Type": "application/json; charset=UTF-8" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: init.signal,
      sends: init.sends,
    });
    const text = await res.text().catch(() => "");
    let j: Envelope<T> = {};
    try {
      j = JSON.parse(text) as Envelope<T>;
    } catch {
      /* not JSON */
    }
    if (j.error && j.error.code && j.error.code !== "ok") throw apiError(j.error, res.status);
    if (!res.ok) {
      await failResponse(SERVICE, new Response(text, { status: res.status }), HINT);
    }
    return (j.data ?? ({} as T)) as T;
  }

  /** Sends the file in order with Content-Range; TikTok answers 206 until the last chunk, then 201. */
  async function upload(uploadUrl: string, media: PublishMedia, plan: { chunkSize: number; count: number }, signal?: AbortSignal): Promise<void> {
    for (let i = 0; i < plan.count; i++) {
      const start = i * plan.chunkSize;
      const end = i === plan.count - 1 ? media.size : start + plan.chunkSize; // last chunk carries the trailing bytes
      const bytes = await media.read(start, end);
      if (bytes.byteLength !== end - start) throw new ConnectorError("The video file could not be read completely.", false);
      let res: Response;
      try {
        res = await fetch(uploadUrl, {
          method: "PUT",
          headers: { "Content-Type": media.mime || "video/mp4", "Content-Length": String(bytes.byteLength), "Content-Range": `bytes ${start}-${end - 1}/${media.size}` },
          body: bytes as unknown as BodyInit,
          redirect: "error",
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(180_000)]) : AbortSignal.timeout(180_000),
        });
      } catch (err) {
        // The upload URL is only valid for one hour and nothing is posted until the last chunk arrives, so a new attempt starts over.
        throw new ConnectorError(`Uploading to TikTok was interrupted (${err instanceof Error ? err.name : "error"}); the video was not posted.`, true);
      }
      if (res.status === 206 || res.status === 201 || res.status === 200) continue;
      if (res.status === 403) throw new ConnectorError("TikTok's upload address expired; the video was not posted.", true);
      if (res.status >= 500) throw new ConnectorError(`TikTok upload failed (HTTP ${res.status}); the video was not posted.`, true);
      throw new ConnectorError(`TikTok upload failed (HTTP ${res.status}).`, false);
    }
  }

  async function waitForStatus(publishId: string, signal?: AbortSignal): Promise<string> {
    for (let attempt = 0; attempt < poll.attempts; attempt++) {
      const d = await api<{ status?: string; fail_reason?: string }>("/v2/post/publish/status/fetch/", { body: { publish_id: publishId }, signal });
      const status = d.status ?? "";
      if (status === "FAILED") {
        const why = d.fail_reason ?? "unknown";
        const retry = why === "internal";
        throw new ConnectorError(`TikTok could not process the video: ${why}${why === "spam_risk_too_many_posts" ? " (post in the TikTok app instead)" : ""}.`, retry);
      }
      if (status === "SEND_TO_USER_INBOX" || status === "PUBLISH_COMPLETE") return status;
      if (attempt < poll.attempts - 1) await sleep(poll.delayMs);
    }
    throw new ConnectorError("The video reached TikTok but TikTok has not confirmed it yet. Check the TikTok app (inbox or profile) before posting it again.", true, true);
  }

  return {
    capabilities: { publish: true, metrics: false, email: false },

    async check(): Promise<HealthResult> {
      try {
        const res = await connectorFetch(SERVICE, `${API}/v2/user/info/?fields=open_id,display_name`, { headers: { Authorization: `Bearer ${await token()}` } });
        const text = await res.text().catch(() => "");
        let j: Envelope<{ user?: { display_name?: string; open_id?: string } }> = {};
        try {
          j = JSON.parse(text) as typeof j;
        } catch {
          /* not JSON */
        }
        if (j.error?.code && j.error.code !== "ok") throw apiError(j.error, res.status);
        if (!res.ok) await failResponse(SERVICE, new Response(text, { status: res.status }), HINT);
        const name = j.data?.user?.display_name;
        const via = opts.mode === "direct" ? (opts.audited ? "direct posting" : "direct posting, private only until audited") : "uploads to your TikTok inbox";
        return { ok: true, status: "operational", accountLabel: `${name ?? "TikTok account"} · ${via}` };
      } catch (err) {
        return healthFromError(err);
      }
    },

    async publish(input: PublishInput, signal?: AbortSignal): Promise<PublishResult> {
      const media = input.media;
      if (!media) throw new ConnectorError("TikTok needs a video; generate one in Creative Studio and attach it to the post.", false);
      if (media.mime && !/^video\/(mp4|quicktime|webm)$/.test(media.mime)) throw new ConnectorError(`TikTok accepts MP4, MOV or WebM video, not ${media.mime}.`, false);
      const plan = planChunks(media.size);
      const source = { source: "FILE_UPLOAD", video_size: media.size, chunk_size: plan.chunkSize, total_chunk_count: plan.count };

      let path: string;
      let body: Record<string, unknown>;
      if (opts.mode === "direct") {
        // TikTok requires creator info to be queried before every direct post; the privacy level must be one it returns.
        const info = await api<{ privacy_level_options?: string[]; max_video_post_duration_sec?: number; duet_disabled?: boolean; stitch_disabled?: boolean; comment_disabled?: boolean }>(
          "/v2/post/publish/creator_info/query/",
          { signal },
        );
        const options = info.privacy_level_options ?? [];
        if (info.max_video_post_duration_sec && media.durationMs && media.durationMs / 1000 > info.max_video_post_duration_sec) {
          throw new ConnectorError(`The video is longer than the ${info.max_video_post_duration_sec} seconds this TikTok account may post.`, false);
        }
        const privacy = opts.audited && options.includes("PUBLIC_TO_EVERYONE") ? "PUBLIC_TO_EVERYONE" : "SELF_ONLY";
        if (!options.includes(privacy)) throw new ConnectorError(`TikTok does not offer the privacy level ${privacy} for this account (${options.join(", ") || "none"}).`, false);
        path = "/v2/post/publish/video/init/";
        body = {
          post_info: {
            title: truncateCaption(input.text),
            privacy_level: privacy,
            disable_duet: info.duet_disabled ?? false,
            disable_stitch: info.stitch_disabled ?? false,
            disable_comment: info.comment_disabled ?? false,
            brand_content_toggle: false,
            brand_organic_toggle: false,
          },
          source_info: source,
        };
      } else {
        // Inbox upload takes no caption or privacy: the person adds them in the TikTok app.
        path = "/v2/post/publish/inbox/video/init/";
        body = { source_info: source };
      }

      // Init creates nothing public (the upload has not started), so a lost answer is safe to retry.
      const init = await api<{ publish_id?: string; upload_url?: string }>(path, { body, signal });
      if (!init.publish_id || !init.upload_url) throw new ConnectorError("TikTok did not return an upload address.", true);
      await upload(init.upload_url, media, plan, signal);
      // From here the video is with TikTok: a lost answer must not trigger a second upload.
      await waitForStatus(init.publish_id, signal);
      // Inbox: a draft waits in the creator's TikTok app, so there is no public address to link to. Direct: the address needs the TikTok username, which the API call does not return.
      return { externalId: init.publish_id, url: "" };
    },

    async getStatus(externalId: string) {
      return { exists: !!externalId };
    },
  };
}
