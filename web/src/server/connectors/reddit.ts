import { connectorFetch, errorDetail, failResponse, healthFromError, norm } from "./http";
import { titleAndBody } from "./tokens";
import { ConnectorError, type HealthResult, type PublishInput, type PublishResult, type PublishingConnector } from "./types";

/**
 * Reddit API (official OAuth, "script" app for the owner's own account). Sources: github.com/reddit-archive/reddit/
 * wiki/OAuth2 (password grant for script apps), reddit.com/dev/api (/api/v1/me, /r/{sub}/about, /api/submit,
 * /api/info). AURA posts only in a subreddit the account moderates (the product's own community), never elsewhere.
 * Reddit's Data API terms require Reddit's approval for commercial use; the owner registers the app.
 */
const OAUTH = "https://oauth.reddit.com";
const TOKEN = "https://www.reddit.com/api/v1/access_token";
const SERVICE = "Reddit";
const HINT = "check the Reddit app's client ID and secret, the username and the password, then reconnect Reddit";
export const REDDIT_TITLE_MAX = 300;

type Listing<T> = { data?: { children?: { data: T }[] } };
type RedditPost = { name: string; id: string; title?: string; permalink?: string; score?: number; num_comments?: number; removed_by_category?: string | null };

export const subredditName = (raw: string) => raw.trim().replace(/^\/?r\//i, "").replace(/\/+$/, "");

export function createRedditConnector(opts: { clientId: string; clientSecret: string; username: string; password: string; subreddit: string }): PublishingConnector {
  const sub = subredditName(opts.subreddit);
  const userAgent = `web:aura-marketing:1.0 (by /u/${opts.username})`;
  let token = "";
  let expiresAt = 0;

  async function accessToken(): Promise<string> {
    if (token && expiresAt - Date.now() > 60_000) return token;
    const res = await connectorFetch(SERVICE, TOKEN, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${Buffer.from(`${opts.clientId}:${opts.clientSecret}`).toString("base64")}`,
        "User-Agent": userAgent,
      },
      body: new URLSearchParams({ grant_type: "password", username: opts.username, password: opts.password }),
    });
    if (!res.ok) await failResponse(SERVICE, res, HINT);
    const j = (await res.json()) as { access_token?: string; expires_in?: number; error?: string };
    if (!j.access_token) throw new ConnectorError(`Reddit refused the login (${j.error ?? "no token"}) — ${HINT}. Accounts with two-factor login cannot use this connection.`, false);
    token = j.access_token;
    expiresAt = Date.now() + (j.expires_in ?? 3600) * 1000;
    return token;
  }

  async function call(path: string, init: { form?: Record<string, string>; sends?: boolean; signal?: AbortSignal } = {}): Promise<Response> {
    return connectorFetch(SERVICE, `${OAUTH}${path}`, {
      method: init.form ? "POST" : "GET",
      headers: { Authorization: `Bearer ${await accessToken()}`, "User-Agent": userAgent, ...(init.form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
      body: init.form ? new URLSearchParams(init.form) : undefined,
      sends: init.sends,
      signal: init.signal,
    });
  }

  async function about(): Promise<{ display_name?: string; subscribers?: number; user_is_moderator?: boolean }> {
    const res = await call(`/r/${encodeURIComponent(sub)}/about`);
    if (!res.ok) await failResponse(SERVICE, res, "check the subreddit name");
    return ((await res.json()) as { data?: { display_name?: string } }).data ?? {};
  }

  return {
    capabilities: { publish: true, metrics: true, email: false },

    async check(): Promise<HealthResult> {
      try {
        const res = await call("/api/v1/me");
        if (!res.ok) await failResponse(SERVICE, res, HINT);
        const me = (await res.json()) as { name?: string };
        const a = await about();
        if (!a.user_is_moderator) return { ok: false, status: "restricted", error: `AURA only posts in a subreddit you moderate; u/${me.name ?? opts.username} is not a moderator of r/${sub}.` };
        return { ok: true, status: "operational", accountLabel: `u/${me.name ?? opts.username} in r/${a.display_name ?? sub}` };
      } catch (err) {
        return healthFromError(err);
      }
    },

    async publish(input: PublishInput, signal?: AbortSignal): Promise<PublishResult> {
      const { title, body } = titleAndBody(input.text, REDDIT_TITLE_MAX);
      if (!title) throw new ConnectorError("A Reddit post needs a title (the first line).", false);
      const res = await call("/api/submit", { form: { sr: sub, kind: "self", title, text: body, api_type: "json", resubmit: "true", sendreplies: "true" }, sends: true, signal });
      if (!res.ok) {
        if (res.status === 403) throw new ConnectorError(`Reddit refused the post: ${await errorDetail(res)}.`, false);
        await failResponse(SERVICE, res, HINT);
      }
      const j = (await res.json()) as { json?: { errors?: string[][]; data?: { id?: string; name?: string; url?: string } } };
      const errs = j.json?.errors ?? [];
      if (errs.length) {
        const [code, msg] = errs[0]!;
        throw new ConnectorError(`Reddit refused the post: ${msg ?? code}.`, code === "RATELIMIT");
      }
      const d = j.json?.data;
      if (!d?.name) throw new ConnectorError("Reddit accepted the post but returned no id.", false, true);
      return { externalId: d.name, url: d.url ?? `https://www.reddit.com/r/${sub}/` };
    },

    async getStatus(externalId: string) {
      const res = await call(`/api/info?id=${encodeURIComponent(externalId)}`);
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const p = ((await res.json()) as Listing<RedditPost>).data?.children?.[0]?.data;
      if (!p || p.removed_by_category) return { exists: false };
      return { exists: true, url: p.permalink ? `https://www.reddit.com${p.permalink}` : undefined, metrics: { score: p.score ?? 0, comments: p.num_comments ?? 0 } };
    },

    async getAudience() {
      const a = await about();
      if (typeof a.subscribers !== "number") throw new ConnectorError("Reddit did not report the member count.", true);
      return { followers: a.subscribers, account: `r/${a.display_name ?? sub}` };
    },

    async findByIdempotency(text: string): Promise<PublishResult | null> {
      const res = await call(`/user/${encodeURIComponent(opts.username)}/submitted?limit=10`);
      if (!res.ok) return null;
      const want = norm(titleAndBody(text, REDDIT_TITLE_MAX).title);
      const hit = (((await res.json()) as Listing<RedditPost>).data?.children ?? []).map((c) => c.data).find((p) => norm(p.title ?? "") === want);
      return hit ? { externalId: hit.name, url: hit.permalink ? `https://www.reddit.com${hit.permalink}` : `https://www.reddit.com/r/${sub}/` } : null;
    },
  };
}
