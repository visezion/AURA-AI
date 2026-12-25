import { and, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { connectors } from "@/db/schema";
import { readSecrets } from "@/server/connectors/registry";
import type { ResearchLogins } from "./types";

/**
 * Logins an organization already connected that research sources can reuse. Today: an operational Bluesky
 * connector (handle + app password), so Bluesky search works without BLUESKY_IDENTIFIER / BLUESKY_APP_PASSWORD.
 * Never throws: research continues without them.
 */
export async function researchLogins(db: Db, organizationId: number): Promise<ResearchLogins> {
  const logins: ResearchLogins = {};
  try {
    const rows = await db
      .select()
      .from(connectors)
      .where(and(eq(connectors.organizationId, organizationId), eq(connectors.kind, "bluesky"), eq(connectors.status, "operational")));
    for (const row of rows) {
      const handle = String(row.config.handle ?? "").trim();
      const password = readSecrets(row).appPassword ?? "";
      if (handle && password) {
        logins.bluesky = { identifier: handle, password, service: String(row.config.service ?? "").trim() || undefined };
        break;
      }
    }
  } catch {
    /* research runs without connected logins */
  }
  return logins;
}
