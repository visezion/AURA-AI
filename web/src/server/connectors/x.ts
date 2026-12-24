import { connectorFetch, failResponse, healthFromError, stripLinks } from "./http";
import { ConnectorError, type HealthResult, type PersistSecrets, type PublishInput, type PublishResult, type PublishingConnector } from "./types";

const API = "https://api.x.com/2";
export const X_TOKEN_URL = "https://api.x.com/2/oauth2/token";
const SERVICE = "X";
const HINT = "press Reconnect on the X connection";

export type XSecrets = { clientId: string; clientSecret: string; accessToken: string; refreshToken?: string; expiresAt?: string };

/** Post URL from id (username known after the first check). */
export const xPostUrl = (id: string, username?: string) => (username ? `https://x.com/${username}/status/${id}` : `https://x.com/i/web/status/${id}`);

/**
 * X API v2 with an OAuth 2.0 user token (Authorization Code + PKCE, refreshed with offline.access).
 * X bills every request to the owner's developer credits, so this connector makes as few calls as possible:
 * no metric reads, no duplicate searches (the Idempotency-Key header covers retries for 24 hours).
 */
export function createXConnector(opts: {
  secrets: XSecrets;
  username?: string;
  includeLinks: boolean;
  persist?: PersistSecrets;
}): PublishingConnector {
  let secrets = { ...opts.secrets };
  let username = opts.username;

  async function token(signal?: AbortSignal): Promise<string> {
    const exp = secrets.expiresAt ? Date.parse(secrets.expiresAt) : NaN;
    if (Number.isFinite(exp) && exp - Date.now() > 60_000) return secrets.accessToken;
    if (!secrets.refreshToken) {
      if (Number.isFinite(exp)) throw new ConnectorError(`X access expired — ${HINT}.`, false);
      return secrets.accessToken;
    }
    const res = await connectorFetch(SERVICE, X_TOKEN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${Buffer.from(`${encodeURIComponent(secrets.clientId)}:${encodeURIComponent(secrets.clientSecret)}`).toString("base64")}`,
      },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: secrets.refreshToken, client_id: secrets.clientId }),
      signal,
    });
    if (!res.ok) await failResponse(SERVICE, res, HINT);
    const j = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
    if (!j.access_token) throw new ConnectorError("X did not return a new access token.", false);
    secrets = {
      ...secrets,
      accessToken: j.access_token,
      refreshToken: j.refresh_token ?? secrets.refreshToken,
      expiresAt: new Date(Date.now() + (j.expires_in ?? 7200) * 1000).toISOString(),
    };
    await opts.persist?.(secrets);
    return secrets.accessToken;
  }

  return {
    capabilities: { publish: true, metrics: false, email: false },

    async check(): Promise<HealthResult> {
      try {
        const res = await connectorFetch(SERVICE, `${API}/users/me`, { headers: { Authorization: `Bearer ${await token()}` } });
        if (!res.ok) await failResponse(SERVICE, res, HINT);
        const j = (await res.json()) as { data?: { username?: string } };
        username = j.data?.username ?? username;
        return { ok: true, status: "operational", accountLabel: username ? `@${username}` : "X account" };
      } catch (err) {
        return healthFromError(err);
      }
    },

    async publish(input: PublishInput, signal?: AbortSignal): Promise<PublishResult> {
      const text = opts.includeLinks ? input.text : stripLinks(input.text);
      if (!text) throw new ConnectorError("Nothing left to post on X after removing links.", false);
      const res = await connectorFetch(SERVICE, `${API}/tweets`, {
        method: "POST",
        headers: { Authorization: `Bearer ${await token(signal)}`, "Content-Type": "application/json", "Idempotency-Key": input.idempotencyKey.slice(0, 255) },
        body: JSON.stringify({ text }),
        signal,
        sends: true,
      });
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const j = (await res.json()) as { data?: { id?: string } };
      if (!j.data?.id) throw new ConnectorError("X accepted the post but returned no id.", false, true);
      return { externalId: j.data.id, url: xPostUrl(j.data.id, username) };
    },

    async getStatus(externalId: string) {
      // Reading a post is billed by X; publishing already returned the id, so no read is made.
      return { exists: true, url: xPostUrl(externalId, username) };
    },
  };
}
