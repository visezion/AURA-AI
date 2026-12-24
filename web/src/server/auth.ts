import "server-only";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { getDb } from "@/db";
import type { Role } from "@/db/schema";
import { SESSION_DAYS, hasRole, validateSession, type SessionContext } from "./auth-core";

export const SESSION_COOKIE = "aura_session";

/** The signed-in user for this request, or null. Cached per request. */
export const getSession = cache(async (): Promise<SessionContext | null> => {
  const store = await cookies();
  return validateSession(await getDb(), store.get(SESSION_COOKIE)?.value);
});

/** Use in pages and server actions. Redirects to /login when signed out. */
export async function requireSession(minimum: Role = "viewer"): Promise<SessionContext> {
  const session = await getSession();
  if (!session) redirect("/login");
  if (!hasRole(session.role, minimum)) {
    throw new Error(`This needs the ${minimum} role or higher. You are ${session.role}.`);
  }
  return session;
}

export async function setSessionCookie(token: string): Promise<void> {
  const store = await cookies();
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
