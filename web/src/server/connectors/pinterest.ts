import { connectorFetch, failResponse, healthFromError, linkRanges, norm, stripLinks } from "./http";
import { titleAndBody } from "./tokens";
import { ConnectorError, mediaKind, readWholeMedia, type HealthResult, type PersistSecrets, type PublishInput, type PublishResult, type PublishingConnector } from "./types";

/**
 * Pinterest API v5 (official). Sources: developers.pinterest.com/docs/api/v5/pins-create (media_source
 * image_base64), /user_account-get, /boards-get, /oauth-token (refresh_token grant). Every Pin needs a picture,
 * which is sent from AURA's storage, so no public address is needed. Apps on Trial access create Pins that only the
 * owner can see until Pinterest grants Standard access.
 */
const API = "https://api.pinterest.com/v5";
const SERVICE = "Pinterest";
const HINT = "create a new Pinterest access token and reconnect Pinterest";
export const PIN_TITLE_MAX = 100;
export const PIN_DESCRIPTION_MAX = 500;

type Pin = { id: string; title?: string; description?: string; link?: string };

/** Title from the first line, description from the rest (links removed: the Pin carries the link itself). */
export function pinFields(text: string, fallbackLink?: string): { title: string; description: string; link?: string } {
  const link = linkRanges(text)[0]?.uri ?? fallbackLink;
  const { title, body } = titleAndBody(stripLinks(text), PIN_TITLE_MAX);
  const description = (body || title).slice(0, PIN_DESCRIPTION_MAX);
  return { title, description, ...(link ? { link } : {}) };
}

export function createPinterestConnector(opts: {
  accessToken: string;
  boardId: string;
  refreshToken?: string;
  clientId?: string;
  clientSecret?: string;
  expiresAt?: string;
  link?: string;
  persist?: PersistSecrets;
}): PublishingConnector {
  let token = opts.accessToken;
  let expiresAt = opts.expiresAt ? Date.parse(opts.expiresAt) : 0;

  async function accessToken(): Promise<string> {
    const canRefresh = opts.refreshToken && opts.clientId && opts.clientSecret;
    if (!canRefresh || (expiresAt && expiresAt - Date.now() > 2 * 86_400_000)) return token;
    const res = await connectorFetch(SERVICE, `${API}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${Buffer.from(`${opts.clientId}:${opts.clientSecret}`).toString("base64")}` },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: opts.refreshToken! }),
    });
    if (!res.ok) {
      if (expiresAt && expiresAt > Date.now()) return token; // still valid; try renewing next time
      await failResponse(SERVICE, res, HINT);
    }
    const j = (await res.json()) as { access_token?: string; expires_in?: number; refresh_token?: string };
    if (!j.access_token) return token;
    token = j.access_token;
    expiresAt = Date.now() + (j.expires_in ?? 30 * 86_400) * 1000;
    await opts.persist?.({ accessToken: token, expiresAt: new Date(expiresAt).toISOString(), ...(j.refresh_token ? { refreshToken: j.refresh_token } : {}) });
    return token;
  }

  async function call(path: string, init: { method?: string; json?: unknown; sends?: boolean; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<Response> {
    return connectorFetch(SERVICE, `${API}${path}`, {
      method: init.method ?? (init.json ? "POST" : "GET"),
      headers: { Authorization: `Bearer ${await accessToken()}`, ...(init.json ? { "Content-Type": "application/json" } : {}) },
      body: init.json ? JSON.stringify(init.json) : undefined,
      sends: init.sends,
      signal: init.signal,
      timeoutMs: init.timeoutMs,
    });
  }

  async function account(): Promise<{ username?: string; follower_count?: number; following_count?: number; pin_count?: number }> {
    const res = await call("/user_account");
    if (!res.ok) await failResponse(SERVICE, res, HINT);
    return res.json() as Promise<{ username?: string }>;
  }

  return {
    capabilities: { publish: true, metrics: true, email: false },

    async check(): Promise<HealthResult> {
      try {
        const a = await account();
        const b = await call(`/boards/${encodeURIComponent(opts.boardId)}`);
        if (!b.ok) await failResponse(SERVICE, b, "check the board ID");
        const board = (await b.json()) as { name?: string };
        return { ok: true, status: "operational", accountLabel: `@${a.username ?? "account"} › ${board.name ?? opts.boardId}` };
      } catch (err) {
        return healthFromError(err);
      }
    },

    async publish(input: PublishInput, signal?: AbortSignal): Promise<PublishResult> {
      const media = input.media;
      if (!media || mediaKind(media) !== "image") throw new ConnectorError("Pinterest needs a picture with every Pin.", false);
      if (!/^image\/(jpeg|png)$/.test(media.mime)) throw new ConnectorError(`Pinterest accepts JPEG or PNG pictures, not ${media.mime}.`, false);
      const bytes = await readWholeMedia(media, 20 * 1024 * 1024);
      const f = pinFields(input.text, opts.link);
      const res = await call("/pins", {
        json: {
          board_id: opts.boardId,
          title: f.title,
          description: f.description,
          ...(f.link ? { link: f.link } : {}),
          ...(media.alt ? { alt_text: media.alt.slice(0, 500) } : {}),
          media_source: { source_type: "image_base64", content_type: media.mime, data: Buffer.from(bytes).toString("base64") },
        },
        sends: true,
        signal,
        timeoutMs: 120_000,
      });
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const pin = (await res.json()) as Pin;
      if (!pin.id) throw new ConnectorError("Pinterest accepted the Pin but returned no id.", false, true);
      return { externalId: pin.id, url: `https://www.pinterest.com/pin/${pin.id}/`, mediaNote: "attached" };
    },

    async getStatus(externalId: string) {
      const res = await call(`/pins/${encodeURIComponent(externalId)}`);
      if (res.status === 404) return { exists: false };
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      return { exists: true, url: `https://www.pinterest.com/pin/${externalId}/` };
    },

    async getAudience() {
      const a = await account();
      if (typeof a.follower_count !== "number") throw new ConnectorError("Pinterest did not report a follower count.", true);
      return { followers: a.follower_count, following: a.following_count, posts: a.pin_count, account: `@${a.username ?? "account"}` };
    },

    async findByIdempotency(text: string): Promise<PublishResult | null> {
      const res = await call(`/boards/${encodeURIComponent(opts.boardId)}/pins?page_size=10`);
      if (!res.ok) return null;
      const want = pinFields(text);
      const hit = (((await res.json()) as { items?: Pin[] }).items ?? []).find((p) => norm(p.title ?? "") === norm(want.title) && norm(p.description ?? "") === norm(want.description));
      return hit ? { externalId: hit.id, url: `https://www.pinterest.com/pin/${hit.id}/` } : null;
    },
  };
}
