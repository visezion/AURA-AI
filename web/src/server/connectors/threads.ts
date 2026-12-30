import { connectorFetch, failResponse, healthFromError, linkRanges, mediaFailureNote, norm } from "./http";
import { metaLongLivedToken, sleep } from "./tokens";
import { ConnectorError, mediaKind, type HealthResult, type PersistSecrets, type PublishInput, type PublishMedia, type PublishResult, type PublishingConnector, type SocialComment } from "./types";

/**
 * Threads API (official). Sources: developers.facebook.com/docs/threads/posts (create a container, then
 * threads_publish), /docs/threads/insights, /docs/threads/get-started/long-lived-tokens. Text posts need nothing
 * else; pictures and videos are fetched by Threads from a public URL, so without one the post goes out as text.
 */
const API = "https://graph.threads.net/v1.0";
const SERVICE = "Threads";
const HINT = "generate a new Threads token in your Meta app and reconnect Threads";
export const THREADS_MAX = 500;
const POLLS = 30;

type ThreadsPost = { id: string; text?: string; permalink?: string };
type ThreadsReply = { id: string; text?: string; username?: string; timestamp?: string; permalink?: string; hide_status?: string };
/** Permissions the Threads token needs to read and answer replies (besides publishing). */
export const THREADS_REPLY_PERMISSIONS = ["threads_read_replies", "threads_manage_replies"];

/** Threads counts 500 characters and links a single topic tag; extra hashtags are left as plain words. */
export function threadsText(text: string): string {
  const t = text.trim();
  return t.length <= THREADS_MAX ? t : `${t.slice(0, THREADS_MAX - 1).trimEnd()}…`;
}

export function createThreadsConnector(opts: { accessToken: string; refreshedAt?: string; persist?: PersistSecrets; sleepMs?: number }): PublishingConnector {
  const token = metaLongLivedToken(SERVICE, (t) => `https://graph.threads.net/refresh_access_token?grant_type=th_refresh_token&access_token=${encodeURIComponent(t)}`, opts);
  const pause = opts.sleepMs ?? 3000;
  let me = "";

  async function get(path: string, signal?: AbortSignal): Promise<Response> {
    return connectorFetch(SERVICE, `${API}/${path}${path.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(await token())}`, { signal });
  }
  async function post(path: string, form: Record<string, string>, sends: boolean, signal?: AbortSignal): Promise<Response> {
    return connectorFetch(SERVICE, `${API}/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...form, access_token: await token() }),
      sends,
      signal,
    });
  }

  async function container(form: Record<string, string>, signal?: AbortSignal): Promise<string> {
    const res = await post("me/threads", form, false, signal);
    if (!res.ok) await failResponse(SERVICE, res, HINT);
    const id = ((await res.json()) as { id?: string }).id;
    if (!id) throw new ConnectorError("Threads did not create a post container.", false);
    return id;
  }

  async function waitReady(id: string, signal?: AbortSignal): Promise<void> {
    for (let i = 0; i < POLLS; i++) {
      const res = await get(`${encodeURIComponent(id)}?fields=status,error_message`, signal);
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const j = (await res.json()) as { status?: string; error_message?: string };
      if (j.status === "FINISHED" || j.status === "PUBLISHED") return;
      if (j.status === "ERROR" || j.status === "EXPIRED") throw new ConnectorError(`Threads could not process the media: ${j.error_message ?? j.status}.`, false);
      await sleep(pause);
    }
    throw new ConnectorError("Threads is still processing the media; AURA will try again later.", true);
  }

  function mediaForm(media: PublishMedia): Record<string, string> {
    if (!media.publicUrl) throw new ConnectorError("Threads only takes pictures and videos from a public web address, and AURA has none yet (set AURA_PUBLIC_URL).", false);
    const video = mediaKind(media) === "video";
    const form: Record<string, string> = video ? { media_type: "VIDEO", video_url: media.publicUrl } : { media_type: "IMAGE", image_url: media.publicUrl };
    if (media.alt) form.alt_text = media.alt.slice(0, 1000);
    return form;
  }

  return {
    capabilities: { publish: true, metrics: true, email: false },

    async check(): Promise<HealthResult> {
      try {
        const res = await get("me?fields=id,username");
        if (!res.ok) await failResponse(SERVICE, res, HINT);
        const j = (await res.json()) as { username?: string; id?: string };
        return { ok: true, status: "operational", accountLabel: `@${j.username ?? j.id}` };
      } catch (err) {
        return healthFromError(err);
      }
    },

    async publish(input: PublishInput, signal?: AbortSignal): Promise<PublishResult> {
      const text = threadsText(input.text);
      let id: string | undefined;
      let mediaNote: string | undefined;
      if (input.media) {
        try {
          id = await container({ ...mediaForm(input.media), text }, signal);
          await waitReady(id, signal);
          mediaNote = "attached";
        } catch (err) {
          if (signal?.aborted || (err instanceof ConnectorError && err.retryable)) throw err;
          mediaNote = mediaFailureNote(mediaKind(input.media), err);
          id = undefined;
        }
      }
      if (!id) {
        const form: Record<string, string> = { media_type: "TEXT", text };
        const link = linkRanges(text)[0]?.uri;
        if (link) form.link_attachment = link;
        id = await container(form, signal);
      }
      const res = await post("me/threads_publish", { creation_id: id }, true, signal);
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const postId = ((await res.json()) as { id?: string }).id;
      if (!postId) throw new ConnectorError("Threads accepted the post but returned no id.", false, true);
      let url = "https://www.threads.net/";
      try {
        const r = await get(`${encodeURIComponent(postId)}?fields=permalink`);
        if (r.ok) url = ((await r.json()) as ThreadsPost).permalink ?? url;
      } catch {
        /* cosmetic */
      }
      return { externalId: postId, url, ...(mediaNote ? { mediaNote } : {}) };
    },

    async getStatus(externalId: string) {
      const res = await get(`${encodeURIComponent(externalId)}?fields=permalink`);
      if (res.status === 400 || res.status === 404) return { exists: false };
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const p = (await res.json()) as ThreadsPost;
      const metrics: Record<string, number> = {};
      try {
        const ins = await get(`${encodeURIComponent(externalId)}/insights?metric=views,likes,replies,reposts,quotes`);
        if (ins.ok) {
          for (const m of ((await ins.json()) as { data?: { name: string; values?: { value?: number }[]; total_value?: { value?: number } }[] }).data ?? []) {
            const v = m.total_value?.value ?? m.values?.[0]?.value;
            if (typeof v === "number") metrics[m.name] = v;
          }
        }
      } catch {
        /* insights need threads_manage_insights; the post still exists */
      }
      return { exists: true, url: p.permalink, metrics };
    },

    async getAudience() {
      const res = await get("me/threads_insights?metric=followers_count");
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const d = ((await res.json()) as { data?: { total_value?: { value?: number } }[] }).data?.[0];
      const followers = d?.total_value?.value;
      if (typeof followers !== "number") throw new ConnectorError("Threads did not report a follower count (add the threads_manage_insights permission).", true);
      return { followers };
    },

    /** GET /{media-id}/replies (threads_read_replies): direct replies to the account's recent posts. */
    async listComments({ posts, since, signal }) {
      if (!me) {
        const r = await get("me?fields=id,username", signal);
        if (!r.ok) await failResponse(SERVICE, r, HINT);
        me = ((await r.json()) as { username?: string }).username ?? "";
      }
      const out: SocialComment[] = [];
      for (const postId of posts.slice(0, 30)) {
        signal?.throwIfAborted();
        const res = await get(`${encodeURIComponent(postId)}/replies?fields=id,text,username,timestamp,permalink,hide_status&reverse=true`, signal);
        if (res.status === 404) continue;
        if (!res.ok) await failResponse(SERVICE, res, HINT);
        for (const r of ((await res.json()) as { data?: ThreadsReply[] }).data ?? []) {
          if (!r.timestamp || !r.text?.trim() || r.username === me || (r.hide_status && r.hide_status !== "NOT_HUSHED")) continue;
          const at = new Date(r.timestamp);
          if (at < since) continue;
          out.push({ externalId: r.id, postExternalId: postId, kind: "reply", author: r.username ? `@${r.username}` : "someone", text: r.text, createdAt: at, url: r.permalink });
        }
      }
      return out.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    },

    /** A text post with reply_to_id, then threads_publish (threads_manage_replies). */
    async replyToComment(comment, text, signal) {
      const id = await container({ media_type: "TEXT", text: threadsText(text), reply_to_id: comment.externalId }, signal);
      const res = await post("me/threads_publish", { creation_id: id }, true, signal);
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const replyId = ((await res.json()) as { id?: string }).id;
      if (!replyId) throw new ConnectorError("Threads accepted the reply but returned no id.", false, true);
      return { externalId: replyId };
    },

    async findByIdempotency(text: string): Promise<PublishResult | null> {
      const res = await get("me/threads?fields=id,text,permalink&limit=10");
      if (!res.ok) return null;
      const want = norm(threadsText(text));
      const hit = (((await res.json()) as { data?: ThreadsPost[] }).data ?? []).find((p) => norm(p.text ?? "") === want);
      return hit ? { externalId: hit.id, url: hit.permalink ?? "https://www.threads.net/" } : null;
    },
  };
}
