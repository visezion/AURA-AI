import { and, eq } from "drizzle-orm";
import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import { getSystemDb } from "@/db";
import { connectors } from "@/db/schema";
import { audit } from "@/server/audit";
import { getSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { checkConnector } from "@/server/connectors/registry";
import { decryptSecret, encryptSecret } from "@/server/crypto";
import { OAUTH_COOKIE, exchangeCode, type OAuthKind, type PendingOAuth } from "@/server/oauth";

export const dynamic = "force-dynamic";

function back(request: NextRequest, params: Record<string, string>) {
  const url = new URL("/settings/connections", request.url);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = NextResponse.redirect(url);
  res.cookies.delete(OAUTH_COOKIE);
  return res;
}

/** The provider sends the owner back here with ?code&state after they approve AURA. */
export async function GET(request: NextRequest, ctx: { params: Promise<{ kind: string }> }) {
  const { kind } = await ctx.params;
  if (kind !== "linkedin" && kind !== "x" && kind !== "search_console" && kind !== "tiktok") return back(request, { oauth: "error", message: "Unknown provider." });

  const session = await getSession();
  if (!session || !hasRole(session.role, "admin")) return back(request, { oauth: "error", message: "Sign in as an admin, then connect again." });

  const store = await cookies();
  let pending: PendingOAuth | null = null;
  try {
    pending = JSON.parse(decryptSecret(store.get(OAUTH_COOKIE)?.value ?? "")) as PendingOAuth;
  } catch {
    pending = null;
  }
  const q = request.nextUrl.searchParams;
  const providerError = q.get("error_description") ?? q.get("error");
  if (providerError) return back(request, { oauth: "error", message: `The provider said: ${providerError.slice(0, 200)}` });
  if (
    !pending ||
    pending.kind !== (kind as OAuthKind) ||
    pending.organizationId !== session.organization.id ||
    pending.exp < Date.now() ||
    !q.get("state") ||
    q.get("state") !== pending.state
  ) {
    return back(request, { oauth: "error", message: "This sign-in link expired or did not start here. Press Connect again." });
  }

  const db = await getSystemDb();
  const [row] = await db
    .select()
    .from(connectors)
    .where(and(eq(connectors.id, pending.connectorId), eq(connectors.organizationId, session.organization.id)));
  if (!row) return back(request, { oauth: "error", message: "The connection was deleted while signing in." });

  let secrets: Record<string, string> = {};
  try {
    secrets = row.encryptedSecret ? (JSON.parse(decryptSecret(row.encryptedSecret)) as Record<string, string>) : {};
  } catch {
    secrets = {};
  }
  const clientId = String(row.config.clientId ?? "");
  if (!clientId || !secrets.clientSecret) return back(request, { oauth: "error", message: "Client ID or secret missing. Connect again." });

  try {
    const tokens = await exchangeCode(pending, q.get("code") ?? "", clientId, secrets.clientSecret);
    const nextSecrets: Record<string, string> = { clientSecret: secrets.clientSecret, accessToken: tokens.accessToken };
    if (tokens.refreshToken) nextSecrets.refreshToken = tokens.refreshToken;
    if (tokens.expiresAt) nextSecrets.expiresAt = tokens.expiresAt;
    if (tokens.refreshExpiresAt) nextSecrets.refreshExpiresAt = tokens.refreshExpiresAt;
    // TikTok access tokens last 2 hours but are refreshed silently; the date that matters is when the refresh token (about 180 days) ends.
    const shownExpiry = kind === "tiktok" ? (tokens.refreshExpiresAt ?? "") : (tokens.expiresAt ?? "");
    const config = { ...row.config, expiresAt: shownExpiry, connectedAt: new Date().toISOString() };
    await db
      .update(connectors)
      .set({
        encryptedSecret: encryptSecret(JSON.stringify(nextSecrets)),
        config,
        status: "not_configured",
      })
      .where(and(eq(connectors.id, row.id), eq(connectors.organizationId, session.organization.id)));
    await audit(db, session.organization.id, { type: "user", id: String(session.user.id) }, "connector.authorized", `connector:${row.id}`, { kind });
    const result = await checkConnector(db, session.organization.id, row.id);
    if (result.ok && kind === "x" && result.accountLabel) {
      await db
        .update(connectors)
        .set({ config: { ...config, username: result.accountLabel.replace(/^@/, "") } })
        .where(and(eq(connectors.id, row.id), eq(connectors.organizationId, session.organization.id)));
    }
    return back(request, result.ok ? { oauth: "ok", message: `${row.name} connected as ${result.accountLabel ?? "your account"}.` } : { oauth: "error", message: result.error ?? "Check failed." });
  } catch (err) {
    return back(request, { oauth: "error", message: err instanceof Error ? err.message.slice(0, 300) : "Sign-in failed." });
  }
}
