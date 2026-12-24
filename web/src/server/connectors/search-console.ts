import { connectorFetch, failResponse, healthFromError } from "./http";
import { ConnectorError, type HealthResult, type PersistSecrets } from "./types";

const SERVICE = "Google Search Console";
const HINT = "reconnect Google Search Console";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://www.googleapis.com/webmasters/v3/sites";

export type SearchRow = { query: string; page: string; clicks: number; impressions: number; ctr: number; position: number };

export type SearchConsoleOptions = {
  clientId: string;
  clientSecret: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: string;
  /** "https://example.com/" (URL-prefix property) or "sc-domain:example.com". */
  siteUrl: string;
  persist?: PersistSecrets;
};

/** Read-only Search Console client: refreshes its own access token and returns search analytics rows. */
export function createSearchConsoleConnector(opts: SearchConsoleOptions) {
  let token = opts.accessToken ?? "";
  let expiresAt = opts.expiresAt ? Date.parse(opts.expiresAt) : 0;

  async function accessToken(): Promise<string> {
    if (token && (!expiresAt || expiresAt - Date.now() > 60_000)) return token;
    if (!opts.refreshToken) {
      if (token) return token;
      throw new ConnectorError("Google Search Console is not connected — reconnect it.", false);
    }
    const res = await connectorFetch(SERVICE, GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: opts.refreshToken, client_id: opts.clientId, client_secret: opts.clientSecret }),
    });
    if (!res.ok) await failResponse(SERVICE, res, HINT);
    const j = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!j.access_token) throw new ConnectorError("Google did not return an access token.", false);
    token = j.access_token;
    expiresAt = Date.now() + (j.expires_in ?? 3600) * 1000;
    await opts.persist?.({ accessToken: token, expiresAt: new Date(expiresAt).toISOString() });
    return token;
  }

  const siteApi = (path = "") => `${API}/${encodeURIComponent(opts.siteUrl)}${path}`;

  return {
    siteUrl: opts.siteUrl,

    async check(): Promise<HealthResult> {
      try {
        const res = await connectorFetch(SERVICE, siteApi(), { headers: { Authorization: `Bearer ${await accessToken()}` } });
        if (!res.ok) await failResponse(SERVICE, res, HINT);
        return { ok: true, status: "operational", accountLabel: opts.siteUrl };
      } catch (err) {
        return healthFromError(err);
      }
    },

    /** Clicks, impressions, CTR and average position by query and page (dates are YYYY-MM-DD). */
    async searchAnalytics(input: { startDate: string; endDate: string; rowLimit?: number }, signal?: AbortSignal): Promise<SearchRow[]> {
      const res = await connectorFetch(SERVICE, siteApi("/searchAnalytics/query"), {
        method: "POST",
        headers: { Authorization: `Bearer ${await accessToken()}`, "Content-Type": "application/json" },
        body: JSON.stringify({ startDate: input.startDate, endDate: input.endDate, dimensions: ["query", "page"], rowLimit: Math.min(input.rowLimit ?? 500, 5000) }),
        signal,
      });
      if (!res.ok) await failResponse(SERVICE, res, HINT);
      const j = (await res.json()) as { rows?: { keys?: string[]; clicks?: number; impressions?: number; ctr?: number; position?: number }[] };
      return (j.rows ?? []).map((r) => ({
        query: r.keys?.[0] ?? "",
        page: r.keys?.[1] ?? "",
        clicks: r.clicks ?? 0,
        impressions: r.impressions ?? 0,
        ctr: r.ctr ?? 0,
        position: r.position ?? 0,
      }));
    },
  };
}
export type SearchConsoleConnector = ReturnType<typeof createSearchConsoleConnector>;
