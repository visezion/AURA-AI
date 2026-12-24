import { connectorFetch, failResponse, healthFromError, linkRanges, norm } from "./http";
import { ConnectorError, type HealthResult, type PublishInput, type PublishResult, type PublishingConnector } from "./types";

export const GRAPH = "https://graph.facebook.com/v27.0";
const SERVICE = "Facebook";
const HINT = "generate a new token in Graph API Explorer and reconnect Facebook";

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
export async function exchangeForPageToken(input: { appId: string; appSecret: string; userToken: string; pageId?: string }): Promise<{ pageId: string; pageName: string; pageToken: string }> {
  const q = new URLSearchParams({ grant_type: "fb_exchange_token", client_id: input.appId, client_secret: input.appSecret, fb_exchange_token: input.userToken });
  const ex = await connectorFetch(SERVICE, `${GRAPH}/oauth/access_token?${q}`);
  if (!ex.ok) await failResponse(SERVICE, ex, "check the App ID, App secret and token");
  const longLived = ((await ex.json()) as { access_token?: string }).access_token;
  if (!longLived) throw new ConnectorError("Facebook did not return a long-lived token.", false);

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
      return { externalId: id, url };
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
