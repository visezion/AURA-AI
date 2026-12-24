import { and, eq, sql } from "drizzle-orm";
import { query, type Db } from "@/db";
import { apiKeys } from "@/db/schema";
import { decryptSecret, encryptSecret, randomToken, sha256 } from "@/server/crypto";

export const API_SCOPES = ["conversions:write", "events:write", "events:visit"] as const;
export type ApiScope = (typeof API_SCOPES)[number];

export const PUBLISHABLE_PREFIX = "aura_pk_";

export type CreatedKey = { id: number; key: string; prefix: string; signingSecret?: string };

/**
 * Creates a key and returns the plaintext once. Only the sha256 hash and a short prefix are stored.
 * A publishable key (aura_pk_...) is safe to embed in a web page: it is forced to the events:visit scope.
 * A signing secret (server keys only) is stored encrypted and returned once.
 */
export async function createApiKey(
  db: Db,
  organizationId: number,
  name: string,
  scopes: ApiScope[],
  userId: number | null,
  opts: { publishable?: boolean; signing?: boolean } = {},
): Promise<CreatedKey> {
  const publishable = !!opts.publishable;
  const key = `${publishable ? PUBLISHABLE_PREFIX : "aura_"}${randomToken(32)}`;
  const prefix = key.slice(0, publishable ? 12 : 8);
  const finalScopes: string[] = publishable ? ["events:visit"] : [...new Set(scopes.filter((s) => s !== "events:visit"))];
  const signingSecret = !publishable && opts.signing ? newSigningSecret() : undefined;
  const [row] = await db
    .insert(apiKeys)
    .values({
      organizationId,
      name: name.trim().slice(0, 80) || "API key",
      prefix,
      keyHash: sha256(key),
      scopes: finalScopes,
      signingSecret: signingSecret ? encryptSecret(signingSecret) : null,
      createdBy: userId,
    })
    .returning({ id: apiKeys.id });
  return { id: row!.id, key, prefix, signingSecret };
}

export const newSigningSecret = () => `whsec_${randomToken(32)}`;

/** Generates (or replaces) the signing secret of a server key. Returns it once; only the encrypted form is stored. */
export async function rotateSigningSecret(db: Db, organizationId: number, keyId: number): Promise<string | null> {
  const secret = newSigningSecret();
  const res = await db
    .update(apiKeys)
    .set({ signingSecret: encryptSecret(secret) })
    .where(
      and(
        eq(apiKeys.id, keyId),
        eq(apiKeys.organizationId, organizationId),
        sql`${apiKeys.revokedAt} is null`,
        sql`left(${apiKeys.prefix}, 8) <> 'aura_pk_'`,
      ),
    )
    .returning({ id: apiKeys.id });
  return res.length ? secret : null;
}

export type AuthenticatedKey = { organizationId: number; keyId: number; signingSecret: string | null; publishable: boolean };

/** Looks the key up by its hash (no plaintext comparison). Revoked keys and keys without the scope are rejected. */
export async function authenticateApiKey(db: Db, raw: string, scope: ApiScope): Promise<AuthenticatedKey | null> {
  if (!raw || raw.length > 200 || !raw.startsWith("aura_")) return null;
  const [row] = await db.select().from(apiKeys).where(eq(apiKeys.keyHash, sha256(raw)));
  if (!row || row.revokedAt) return null;
  if (!row.scopes.includes(scope)) return null;
  await query(db, sql`
    update api_keys set last_used_at = now()
    where id = ${row.id} and (last_used_at is null or last_used_at < now() - interval '1 minute')
  `);
  let signingSecret: string | null = null;
  if (row.signingSecret) {
    try {
      signingSecret = decryptSecret(row.signingSecret);
    } catch {
      // An unreadable secret must never silently downgrade to "unsigned": treat the key as unusable.
      return null;
    }
  }
  return { organizationId: row.organizationId, keyId: row.id, signingSecret, publishable: raw.startsWith(PUBLISHABLE_PREFIX) };
}

export async function verifyApiKey(db: Db, raw: string, scope: ApiScope): Promise<{ organizationId: number; keyId: number } | null> {
  const k = await authenticateApiKey(db, raw, scope);
  return k ? { organizationId: k.organizationId, keyId: k.keyId } : null;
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
