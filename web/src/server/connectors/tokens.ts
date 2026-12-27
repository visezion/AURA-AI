import { connectorFetch, failResponse } from "./http";
import { GOOGLE_TOKEN_URL } from "./search-console";
import { ConnectorError, type PersistSecrets } from "./types";

/**
 * Google OAuth access tokens for connectors set up with a refresh token (YouTube, Google Business Profile).
 * The owner creates the refresh token once with their own OAuth client (for example in Google's OAuth Playground),
 * so AURA needs no public redirect address. Access tokens last about an hour and are renewed here.
 */
export function googleAccessToken(
  service: string,
  hint: string,
  opts: { clientId: string; clientSecret: string; refreshToken: string; accessToken?: string; expiresAt?: string; persist?: PersistSecrets },
): () => Promise<string> {
  let token = opts.accessToken ?? "";
  let expiresAt = opts.expiresAt ? Date.parse(opts.expiresAt) : 0;
  return async () => {
    if (token && expiresAt - Date.now() > 60_000) return token;
    const res = await connectorFetch(service, GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: opts.refreshToken, client_id: opts.clientId, client_secret: opts.clientSecret }),
    });
    if (!res.ok) await failResponse(service, res, hint);
    const j = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!j.access_token) throw new ConnectorError(`Google did not return an access token for ${service}.`, false);
    token = j.access_token;
    expiresAt = Date.now() + (j.expires_in ?? 3600) * 1000;
    await opts.persist?.({ accessToken: token, expiresAt: new Date(expiresAt).toISOString() });
    return token;
  };
}

/** Meta long-lived tokens (Instagram, Threads) last 60 days; renewing weekly keeps them alive while AURA posts. */
export const META_REFRESH_AFTER_MS = 7 * 86_400_000;

/**
 * Renews an Instagram or Threads long-lived token when it was last renewed over a week ago (a token must be at
 * least a day old to be renewed). A failed renewal keeps the current token: it still works until it expires.
 */
export function metaLongLivedToken(
  service: string,
  refreshUrl: (token: string) => string,
  opts: { accessToken: string; refreshedAt?: string; persist?: PersistSecrets },
): () => Promise<string> {
  let token = opts.accessToken;
  let refreshedAt = opts.refreshedAt ? Date.parse(opts.refreshedAt) : 0;
  return async () => {
    if (refreshedAt && Date.now() - refreshedAt < META_REFRESH_AFTER_MS) return token;
    try {
      const res = await connectorFetch(service, refreshUrl(token));
      if (res.ok) {
        const j = (await res.json()) as { access_token?: string };
        if (j.access_token) {
          token = j.access_token;
          refreshedAt = Date.now();
          await opts.persist?.({ accessToken: token, refreshedAt: new Date(refreshedAt).toISOString() });
        }
      } else if (!refreshedAt) {
        // A brand-new token cannot be renewed yet; try again tomorrow instead of on every call.
        refreshedAt = Date.now() - META_REFRESH_AFTER_MS + 86_400_000;
      }
    } catch {
      /* keep the current token */
    }
    return token;
  };
}

/** The first line of a post as a title (blogs, YouTube, Pinterest, Reddit), and the rest as the body. */
export function titleAndBody(text: string, max: number): { title: string; body: string } {
  const lines = text.trim().split("\n");
  const first = (lines[0] ?? "").replace(/^#+\s*/, "").trim();
  const rest = lines.slice(1).join("\n").trim();
  if (first.length <= max) return { title: first, body: rest };
  let cut = first.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  if (space > max * 0.6) cut = cut.slice(0, space);
  return { title: `${cut.trimEnd()}…`, body: text.trim() };
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
