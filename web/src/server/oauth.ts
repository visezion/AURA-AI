import "server-only";
import crypto from "node:crypto";
import { connectorFetch, failResponse } from "./connectors/http";
import { TIKTOK_AUTHORIZE_URL, TIKTOK_TOKEN_URL, tiktokScopes } from "./connectors/tiktok";
import { X_TOKEN_URL } from "./connectors/x";
import { ConnectorError } from "./connectors/types";

export type OAuthKind = "linkedin" | "x" | "search_console" | "tiktok" | "youtube" | "google_business";
/** Kinds connected by pasting a refresh token that can also sign in with Google again from Aura (same OAuth client). */
export const GOOGLE_RECONNECT_KINDS = ["youtube", "google_business"] as const;

type Provider = {
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
  pkce: boolean;
  /** How the client authenticates at the token endpoint. */
  clientAuth: "body" | "basic";
  /** Extra authorize-URL parameters (e.g. Google's offline access so a refresh token is issued). */
  extraParams?: Record<string, string>;
  service?: string;
  /** TikTok calls the client id "client_key" and separates scopes with commas. */
  clientIdParam?: string;
  scopeSeparator?: string;
};

export const OAUTH_PROVIDERS: Record<OAuthKind, Provider> = {
  linkedin: {
    authorizeUrl: "https://www.linkedin.com/oauth/v2/authorization",
    tokenUrl: "https://www.linkedin.com/oauth/v2/accessToken",
    scopes: ["openid", "profile", "w_member_social"],
    pkce: false,
    clientAuth: "body",
  },
  x: {
    authorizeUrl: "https://x.com/i/oauth2/authorize",
    tokenUrl: X_TOKEN_URL,
    scopes: ["tweet.read", "tweet.write", "users.read", "offline.access"],
    pkce: true,
    clientAuth: "basic",
  },
  search_console: {
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scopes: ["https://www.googleapis.com/auth/webmasters.readonly"],
    pkce: false,
    clientAuth: "body",
    extraParams: { access_type: "offline", prompt: "consent" },
    service: "Google Search Console",
  },
  // Reconnect only (first connection pastes a refresh token): the same Google OAuth client, with Aura's callback added
  // to its redirect URIs. youtube.force-ssl lets Aura answer comments.
  youtube: {
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scopes: ["https://www.googleapis.com/auth/youtube.upload", "https://www.googleapis.com/auth/youtube.readonly", "https://www.googleapis.com/auth/youtube.force-ssl"],
    pkce: false,
    clientAuth: "body",
    extraParams: { access_type: "offline", prompt: "consent", include_granted_scopes: "true" },
    service: "YouTube",
  },
  google_business: {
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scopes: ["https://www.googleapis.com/auth/business.manage"],
    pkce: false,
    clientAuth: "body",
    extraParams: { access_type: "offline", prompt: "consent", include_granted_scopes: "true" },
    service: "Google Business Profile",
  },
  // Login Kit for Web: PKCE (code_verifier) is documented as required for mobile/desktop only, so it is not sent here.
  tiktok: {
    authorizeUrl: TIKTOK_AUTHORIZE_URL,
    tokenUrl: TIKTOK_TOKEN_URL,
    scopes: tiktokScopes("inbox"),
    pkce: false,
    clientAuth: "body",
    service: "TikTok",
    clientIdParam: "client_key",
    scopeSeparator: ",",
    // Always show TikTok's consent page, even when the person approved Aura before: they see what is granted and can
    // pick another account when reconnecting.
    extraParams: { disable_auto_auth: "1" },
  },
};

export const OAUTH_COOKIE = "aura_oauth";

/** What is remembered between leaving for the provider and coming back (kept in an encrypted, short-lived cookie). */
export type PendingOAuth = { kind: OAuthKind; connectorId: number; organizationId: number; state: string; verifier: string; redirectUri: string; exp: number; /** Scopes to request instead of the provider default (TikTok: depends on the posting mode). */ scopes?: string[] };

const b64url = (buf: Buffer) => buf.toString("base64url");

export function newPending(kind: OAuthKind, connectorId: number, organizationId: number, redirectUri: string, scopes?: string[]): PendingOAuth {
  return {
    kind,
    connectorId,
    organizationId,
    redirectUri,
    state: b64url(crypto.randomBytes(24)),
    verifier: b64url(crypto.randomBytes(48)),
    exp: Date.now() + 10 * 60_000,
    ...(scopes ? { scopes } : {}),
  };
}

export function authorizeUrl(p: PendingOAuth, clientId: string): string {
  const prov = OAUTH_PROVIDERS[p.kind];
  const q = new URLSearchParams({
    response_type: "code",
    [prov.clientIdParam ?? "client_id"]: clientId,
    redirect_uri: p.redirectUri,
    state: p.state,
    scope: (p.scopes ?? prov.scopes).join(prov.scopeSeparator ?? " "),
  });
  for (const [k, v] of Object.entries(prov.extraParams ?? {})) q.set(k, v);
  if (prov.pkce) {
    q.set("code_challenge", b64url(crypto.createHash("sha256").update(p.verifier).digest()));
    q.set("code_challenge_method", "S256");
  }
  return `${prov.authorizeUrl}?${q}`;
}

export type TokenSet = { accessToken: string; refreshToken?: string; expiresAt?: string; refreshExpiresAt?: string };

export async function exchangeCode(p: PendingOAuth, code: string, clientId: string, clientSecret: string): Promise<TokenSet> {
  const prov = OAUTH_PROVIDERS[p.kind];
  const body = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: p.redirectUri, [prov.clientIdParam ?? "client_id"]: clientId });
  if (prov.pkce) body.set("code_verifier", p.verifier);
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
  if (prov.clientAuth === "basic") headers.Authorization = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString("base64")}`;
  else body.set("client_secret", clientSecret);
  const service = prov.service ?? (p.kind === "x" ? "X" : "LinkedIn");
  const res = await connectorFetch(service, prov.tokenUrl, { method: "POST", headers, body });
  if (!res.ok) await failResponse(service, res, "check the client ID, secret and redirect URL");
  const j = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number; refresh_expires_in?: number; error?: string; error_description?: string };
  if (!j.access_token) throw new ConnectorError(`${service} did not return an access token${j.error_description ? ` (${j.error_description.slice(0, 200)})` : j.error ? ` (${String(j.error).slice(0, 100)})` : ""}.`, false);
  const at = (s?: number) => (s ? new Date(Date.now() + s * 1000).toISOString() : undefined);
  return { accessToken: j.access_token, refreshToken: j.refresh_token, expiresAt: at(j.expires_in), refreshExpiresAt: at(j.refresh_expires_in) };
}

/** The address the provider sends the owner back to. X only accepts 127.0.0.1 (not localhost) for local use. */
export function redirectUriFor(kind: OAuthKind, origin: string): string {
  return `${origin.replace(/\/+$/, "")}/api/oauth/${kind}/callback`;
}
