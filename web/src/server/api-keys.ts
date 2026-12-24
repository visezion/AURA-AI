import { and, eq, sql } from "drizzle-orm";
import { query, type Db } from "@/db";
import { apiKeys } from "@/db/schema";
import { randomToken, sha256 } from "@/server/crypto";

export const API_SCOPES = ["conversions:write"] as const;
export type ApiScope = (typeof API_SCOPES)[number];

/** Creates a key and returns the plaintext once. Only the sha256 hash and an 8-character prefix are stored. */
export async function createApiKey(
  db: Db,
  organizationId: number,
  name: string,
  scopes: ApiScope[],
  userId: number | null,
): Promise<{ id: number; key: string; prefix: string }> {
  const key = `aura_${randomToken(32)}`;
  const prefix = key.slice(0, 8);
  const [row] = await db
    .insert(apiKeys)
    .values({ organizationId, name: name.trim().slice(0, 80) || "API key", prefix, keyHash: sha256(key), scopes, createdBy: userId })
    .returning({ id: apiKeys.id });
  return { id: row!.id, key, prefix };
}

/** Looks the key up by its hash (no plaintext comparison). Revoked keys and keys without the scope are rejected. */
export async function verifyApiKey(db: Db, raw: string, scope: ApiScope): Promise<{ organizationId: number; keyId: number } | null> {
  if (!raw || raw.length > 200 || !raw.startsWith("aura_")) return null;
  const [row] = await db.select().from(apiKeys).where(eq(apiKeys.keyHash, sha256(raw)));
  if (!row || row.revokedAt) return null;
  if (!row.scopes.includes(scope)) return null;
  await query(db, sql`
    update api_keys set last_used_at = now()
    where id = ${row.id} and (last_used_at is null or last_used_at < now() - interval '1 minute')
  `);
  return { organizationId: row.organizationId, keyId: row.id };
}

export async function revokeApiKey(db: Db, organizationId: number, keyId: number): Promise<boolean> {
  const res = await db
    .update(apiKeys)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiKeys.id, keyId), eq(apiKeys.organizationId, organizationId), sql`${apiKeys.revokedAt} is null`))
    .returning({ id: apiKeys.id });
  return res.length > 0;
}

/** True when the key exists and is not revoked, whatever its scopes. Used to tell 403 from 401. */
export async function isActiveApiKey(db: Db, raw: string): Promise<boolean> {
  if (!raw || raw.length > 200) return false;
  const [row] = await db.select({ revokedAt: apiKeys.revokedAt }).from(apiKeys).where(eq(apiKeys.keyHash, sha256(raw)));
  return !!row && !row.revokedAt;
}
