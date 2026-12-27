import { runAsTenant } from "@/db/tenant";
import { audit } from "@/server/audit";
import { getDb } from "@/db";
import { getSession } from "@/server/auth";
import type { SessionContext } from "@/server/auth-core";
import { isServerOwner } from "./index";

/** Same-origin check for the backup routes (route handlers do not get the origin check server actions have). */
export function sameOrigin(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return false;
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).host === request.headers.get("host");
  } catch {
    return false;
  }
}

/** The signed-in server owner, or null. */
export async function serverOwnerSession(): Promise<SessionContext | null> {
  const session = await getSession();
  if (!session) return null;
  return (await isServerOwner(await getDb(), session)) ? session : null;
}

/**
 * Audit entry from a backup route. Route handlers do not get the tenant context pages and actions get from
 * requireSession, and with row-level security on, an insert without it is refused; so it runs in the owner's tenant.
 */
export async function auditBackup(session: SessionContext, action: string, details: Record<string, unknown> = {}): Promise<void> {
  const db = await getDb();
  // Best effort: a failed audit write must not break a download or upload that already worked.
  await runAsTenant(session.organization.id, async () => await audit(db, session.organization.id, { type: "user", id: String(session.user.id) }, action, "server", details)).catch(
    (e: unknown) => console.error(`[backup] audit ${action} failed:`, (e as Error).message),
  );
}
