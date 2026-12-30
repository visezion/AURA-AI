import { mediaFailureNote, toBlob } from "./http";
import { ConnectorError, mediaKind, readWholeMedia, type HealthResult, type PublishInput, type PublishMedia, type PublishResult, type PublishingConnector, type SocialComment } from "./types";

const TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 120_000;
const MAX_MEDIA_BYTES = 99 * 1024 * 1024;

function normaliseInstance(instanceUrl: string): URL {
  let url: URL;
  try {
    url = new URL(instanceUrl.trim());
  } catch {
    throw new ConnectorError("Mastodon instance URL is not a valid URL.", false);
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new ConnectorError("Mastodon instance URL must use https://.", false);
  }
  return url;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&");
}

function htmlToPlain(html: string): string {
  return decodeEntities(html.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>\s*<p>/gi, "\n\n").replace(/<[^>]*>/g, "")).trim();
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

type MastoNotification = { id: string; type: string; created_at: string; account?: { id: string; acct?: string; display_name?: string }; status?: Status };
type Status = {
  id: string;
  created_at?: string;
  in_reply_to_id?: string | null;
  visibility?: string;
  account?: { id: string; acct?: string };
  url?: string | null;
  uri?: string;
  content?: string;
  favourites_count?: number;
  reblogs_count?: number;
  replies_count?: number;
};

export function createMastodonConnector(opts: {
  instanceUrl: string;
  accessToken: string;
  /** How long to wait for a 202 (still processing) upload; tests shorten it. */
  poll?: { attempts: number; delayMs: number };
}): PublishingConnector {
  const poll = opts.poll ?? { attempts: 20, delayMs: 1500 };
  const base = normaliseInstance(opts.instanceUrl);
  const host = base.host;

  async function call(
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: string | FormData; signal?: AbortSignal; timeoutMs?: number } = {},
    sent = false,
  ): Promise<Response> {
    const signals = [AbortSignal.timeout(init.timeoutMs ?? TIMEOUT_MS)];
    if (init.signal) signals.push(init.signal);
    try {
      return await fetch(new URL(path, base), {
        method: init.method ?? "GET",
        headers: { Authorization: `Bearer ${opts.accessToken}`, Accept: "application/json", ...init.headers },
        body: init.body,
        redirect: "error",
        signal: AbortSignal.any(signals),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.name : "error";
      if (sent) {
        throw new ConnectorError(`Request to Mastodon ended without a response (${reason}); the post may or may not exist.`, true, true);
      }
      throw new ConnectorError(`Could not reach Mastodon (${reason}).`, true);
    }
  }

  async function fail(res: Response): Promise<never> {
    let detail = "";
    try {
      const j = (await res.json()) as { error?: string };
      detail = j.error ?? "";
    } catch {
      /* ignore */
    }
    if (res.status === 401 || res.status === 403) throw new ConnectorError("Mastodon token rejected — reconnect Mastodon.", false, false, res.status === 401);
    if (res.status === 422) throw new ConnectorError(`Mastodon rejected the post: ${detail || "unprocessable"}`, false);
    if (res.status === 429 || res.status >= 500) throw new ConnectorError(`Mastodon is busy or unavailable (HTTP ${res.status}).`, true);
    throw new ConnectorError(`Mastodon returned HTTP ${res.status}${detail ? `: ${detail}` : ""}.`, false);
  }

  /** Official media upload: POST /api/v2/media (multipart); 202 means still processing, so poll GET /api/v1/media/:id until 200. */
  async function uploadMedia(media: PublishMedia, signal?: AbortSignal): Promise<string> {
    const bytes = await readWholeMedia(media, MAX_MEDIA_BYTES);
    const form = new FormData();
    form.append("file", toBlob(bytes, media.mime), `${media.assetId}.${media.mime.split("/")[1] ?? "bin"}`);
    if (media.alt) form.append("description", media.alt.slice(0, 1500));
    const res = await call("/api/v2/media", { method: "POST", body: form, signal, timeoutMs: UPLOAD_TIMEOUT_MS });
    if (res.status !== 200 && res.status !== 202) await fail(res);
    const j = (await res.json()) as { id?: string };
    if (!j.id) throw new ConnectorError("Mastodon accepted the upload but returned no media id.", false);
    if (res.status === 202) {
      for (let i = 0; i < poll.attempts; i++) {
        await new Promise((r) => setTimeout(r, poll.delayMs));
        const st = await call(`/api/v1/media/${encodeURIComponent(j.id)}`, { signal });
        if (st.status === 200) return j.id;
        if (st.status !== 206) await fail(st);
      }
      throw new ConnectorError("Mastodon is still processing the upload.", false);
    }
    return j.id;
  }

  return {
    capabilities: { publish: true, metrics: true, email: false },

    async check(): Promise<HealthResult> {
      try {
        const res = await call("/api/v1/accounts/verify_credentials");
        if (!res.ok) await fail(res);
        const me = (await res.json()) as { username?: string };
        return { ok: true, status: "operational", accountLabel: `@${me.username ?? "unknown"}@${host}` };
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Check failed";
        const restricted = err instanceof ConnectorError && !err.retryable && /rejected/.test(msg);
        return { ok: false, status: restricted ? "restricted" : "error", error: msg };
      }
    },

    async publish(input: PublishInput, signal?: AbortSignal): Promise<PublishResult> {
      let mediaId: string | undefined;
      let mediaNote: string | undefined;
      if (input.media) {
        try {
          mediaId = await uploadMedia(input.media, signal);
          mediaNote = "attached";
        } catch (err) {
          if (signal?.aborted) throw err;
          mediaNote = mediaFailureNote(mediaKind(input.media), err);
        }
      }
      const res = await call(
        "/api/v1/statuses",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": input.idempotencyKey },
          body: JSON.stringify({ status: input.text, visibility: input.visibility ?? "public", ...(mediaId ? { media_ids: [mediaId] } : {}) }),
          signal,
        },
        true,
      );
      if (!res.ok) await fail(res);
      const s = (await res.json()) as Status;
      return { externalId: s.id, url: s.url ?? s.uri ?? new URL(`/statuses/${s.id}`, base).toString(), ...(mediaNote ? { mediaNote } : {}) };
    },

    async getStatus(externalId: string) {
      const res = await call(`/api/v1/statuses/${encodeURIComponent(externalId)}`);
      if (res.status === 404) return { exists: false };
      if (!res.ok) await fail(res);
      const s = (await res.json()) as Status;
      return {
        exists: true,
        url: s.url ?? s.uri,
        metrics: {
          favourites: s.favourites_count ?? 0,
          reblogs: s.reblogs_count ?? 0,
          replies: s.replies_count ?? 0,
        },
      };
    },

    async getAudience() {
      const res = await call("/api/v1/accounts/verify_credentials");
      if (!res.ok) await fail(res);
      const me = (await res.json()) as { username?: string; followers_count?: number; following_count?: number; statuses_count?: number };
      if (typeof me.followers_count !== "number") throw new ConnectorError("Mastodon did not report a follower count.", true);
      return { followers: me.followers_count, following: me.following_count, posts: me.statuses_count, account: `@${me.username ?? "unknown"}@${host}` };
    },

    /** GET /api/v1/notifications?types[]=mention: replies to the account and mentions of it (public or unlisted only). */
    async listComments({ since, signal }) {
      const res = await call("/api/v1/notifications?types[]=mention&limit=40", { signal });
      if (!res.ok) await fail(res);
      const out: SocialComment[] = [];
      for (const n of (await res.json()) as MastoNotification[]) {
        const st = n.status;
        if (n.type !== "mention" || !st || (st.visibility !== "public" && st.visibility !== "unlisted")) continue;
        const at = new Date(st.created_at ?? n.created_at);
        if (Number.isNaN(at.getTime()) || at < since) continue;
        const acct = n.account?.acct ?? st.account?.acct ?? "";
        out.push({
          externalId: st.id,
          postExternalId: st.in_reply_to_id ?? "",
          kind: st.in_reply_to_id ? "reply" : "mention",
          author: acct ? `@${acct}` : "someone",
          text: htmlToPlain(st.content ?? ""),
          createdAt: at,
          url: st.url ?? st.uri,
          meta: { acct, visibility: st.visibility },
        });
      }
      return out;
    },

    /** POST /api/v1/statuses with in_reply_to_id; the reply starts with the person's handle, as Mastodon expects. */
    async replyToComment(comment, text, signal) {
      const acct = comment.meta?.acct;
      const status = acct && !text.includes(`@${acct}`) ? `@${acct} ${text}` : text;
      const res = await call(
        "/api/v1/statuses",
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status, in_reply_to_id: comment.externalId, visibility: comment.meta?.visibility === "unlisted" ? "unlisted" : "public" }), signal },
        true,
      );
      if (!res.ok) await fail(res);
      const s = (await res.json()) as Status;
      return { externalId: s.id, url: s.url ?? s.uri ?? undefined };
    },

    async findByIdempotency(text: string): Promise<PublishResult | null> {
      const meRes = await call("/api/v1/accounts/verify_credentials");
      if (!meRes.ok) await fail(meRes);
      const me = (await meRes.json()) as { id: string };
      const res = await call(`/api/v1/accounts/${encodeURIComponent(me.id)}/statuses?limit=20`);
      if (!res.ok) await fail(res);
      const list = (await res.json()) as Status[];
      const want = norm(text);
      const hit = list.find((s) => norm(htmlToPlain(s.content ?? "")) === want);
      return hit ? { externalId: hit.id, url: hit.url ?? hit.uri ?? "" } : null;
    },
  };
}
