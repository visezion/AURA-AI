import "server-only";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { getDb } from "@/db";
import { enterTenant, openTenantSlot, registerRequestHolder, type Tenant } from "@/db/tenant";
import { decryptSecret, encryptSecret, randomToken } from "./crypto";
import type { Role } from "@/db/schema";
import { SESSION_DAYS, destroySession, hasRole, validateSession, type SessionContext } from "./auth-core";

export const SESSION_COOKIE = "aura_session";

/** The signed-in user for this request, or null. Cached per request. */
export const getSession = cache(async (): Promise<SessionContext | null> => {
  const store = await cookies();
  return validateSession(await getDb(), store.get(SESSION_COOKIE)?.value);
});

/** Per-request tenant holder: enterWith in an async helper does not reach its caller, this does. */
const requestTenant = cache((): { tenant: Tenant | undefined } => ({ tenant: undefined }));
registerRequestHolder(requestTenant);

/** Use in pages and server actions. Redirects to /login when signed out. */
export async function requireSession(minimum: Role = "viewer"): Promise<SessionContext> {
  const slot = openTenantSlot(); // before the first await, so the caller sees the tenant set below
  const session = await getSession();
  if (!session) redirect("/login");
  slot.tenant = session.organization.id;
  enterTenant(session.organization.id);
  if (!hasRole(session.role, minimum)) {
    throw new Error(`This needs the ${minimum} role or higher. You are ${session.role}.`);
  }
  return session;
}

/** Signing in rotates the session: a previous cookie's session is revoked, never reused. */
export async function setSessionCookie(token: string): Promise<void> {
  const store = await cookies();
  const previous = store.get(SESSION_COOKIE)?.value;
  if (previous && previous !== token) {
    await destroySession(await getDb(), previous).catch(() => {});
  }
  store.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production" && process.env.AURA_INSECURE_COOKIES !== "true",
    path: "/",
    maxAge: SESSION_DAYS * 86_400,
  });
}

export async function clearSessionCookie(): Promise<string | undefined> {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  store.delete(SESSION_COOKIE);
  return token;
}

export async function requestMeta(): Promise<{ ip: string; userAgent: string }> {
  const h = await headers();
  const ip = (h.get("x-forwarded-for")?.split(",")[0] ?? h.get("x-real-ip") ?? "local").trim();
  return { ip, userAgent: h.get("user-agent") ?? "" };
}

/* Pending second factor: after a correct password and before a valid code, no session exists. */
export const MFA_COOKIE = "aura_mfa";
const MFA_MINUTES = 5;

const secureCookies = () => process.env.NODE_ENV === "production" && process.env.AURA_INSECURE_COOKIES !== "true";

/** Encrypted (AES-GCM), httpOnly, lax, 5 minutes: carries the user id, expiry and a nonce. */
export async function setMfaCookie(userId: number): Promise<void> {
  const store = await cookies();
  const payload = JSON.stringify({ u: userId, exp: Date.now() + MFA_MINUTES * 60_000, n: randomToken(12) });
  store.set(MFA_COOKIE, encryptSecret(payload), {
    httpOnly: true,
    sameSite: "lax",
    secure: secureCookies(),
    path: "/login",
    maxAge: MFA_MINUTES * 60,
  });
}

export async function readMfaCookie(): Promise<number | null> {
  const store = await cookies();
  const raw = store.get(MFA_COOKIE)?.value;
  if (!raw || raw.length > 600) return null;
  try {
    const p = JSON.parse(decryptSecret(raw)) as { u?: unknown; exp?: unknown; n?: unknown };
    if (typeof p.u !== "number" || typeof p.exp !== "number" || typeof p.n !== "string" || p.exp < Date.now()) return null;
    return p.u;
  } catch {
    return null;
  }
}

export async function clearMfaCookie(): Promise<void> {
  const store = await cookies();
  store.set(MFA_COOKIE, "", { httpOnly: true, sameSite: "lax", secure: secureCookies(), path: "/login", maxAge: 0 });
}
