import { and, eq, gt, sql } from "drizzle-orm";
import { query, type Db } from "@/db";
import { appSettings, memberships, organizations, sessions, users, type Role } from "@/db/schema";
import { audit } from "./audit";
import { hashPassword, randomToken, sha256, verifyPassword } from "./crypto";
import { rateLimit } from "./rate-limit";

export const SESSION_DAYS = 14;
export const ROLE_RANK: Record<Role, number> = { viewer: 0, editor: 1, admin: 2, owner: 3 };
const LOCK_AFTER = 8;
const LOCK_MINUTES = 15;

export type SessionContext = {
  user: { id: number; email: string; name: string };
  organization: typeof organizations.$inferSelect;
  role: Role;
  sessionId: string;
};

export function validatePasswordStrength(password: string): string | null {
  if (password.length < 12) return "Use at least 12 characters.";
  if (password.length > 200) return "That password is too long.";
  if (!/[a-zA-Z]/.test(password) || !/[0-9\W_]/.test(password)) return "Mix letters with numbers or symbols.";
  return null;
}

export async function userCount(db: Db): Promise<number> {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(users);
  return row.n;
}

/**
 * One-time setup token that must be presented to create the first owner. It is printed to the
 * server log on start-up (or taken from AURA_SETUP_TOKEN) so a stranger cannot claim a fresh install.
 */
export async function ensureSetupToken(db: Db): Promise<string | null> {
  if ((await userCount(db)) > 0) return null;
  const token = process.env.AURA_SETUP_TOKEN || randomToken(18);
  await db
    .insert(appSettings)
    .values({ key: "setup_token_hash", value: sha256(token) })
    .onConflictDoUpdate({ target: appSettings.key, set: { value: sha256(token), updatedAt: new Date() } });
  return token;
}

export async function checkSetupToken(db: Db, token: string): Promise<boolean> {
  const [row] = await db.select().from(appSettings).where(eq(appSettings.key, "setup_token_hash"));
  return Boolean(row && token && row.value === sha256(token.trim()));
}

/** Creates the first owner. Existing (pre-login) data belongs to the default organization, which they own. */
export async function createFirstOwner(
  db: Db,
  input: { email: string; name: string; password: string; organizationName: string },
): Promise<{ userId: number; organizationId: number }> {
  return db.transaction(async (tx) => {
    const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(users);
    if (n > 0) throw new Error("An owner already exists.");
    const [user] = await tx
      .insert(users)
      .values({ email: input.email.toLowerCase(), name: input.name, passwordHash: await hashPassword(input.password) })
      .returning();
    let [org] = await tx.select().from(organizations).where(eq(organizations.slug, "default"));
    if (org) {
      [org] = await tx.update(organizations).set({ name: input.organizationName }).where(eq(organizations.id, org.id)).returning();
    } else {
      [org] = await tx.insert(organizations).values({ name: input.organizationName, slug: "default" }).returning();
    }
    await tx.insert(memberships).values({ userId: user.id, organizationId: org.id, role: "owner" });
    await tx.delete(appSettings).where(eq(appSettings.key, "setup_token_hash"));
    await audit(tx as unknown as Db, org.id, { type: "user", id: String(user.id) }, "owner.created", user.email);
    return { userId: user.id, organizationId: org.id };
  });
}

export type LoginResult = { ok: true; token: string } | { ok: false; error: string };

export async function login(
  db: Db,
  emailRaw: string,
  password: string,
  meta: { ip: string; userAgent: string },
): Promise<LoginResult> {
  const email = emailRaw.trim().toLowerCase();
  const generic = "Email or password is not right.";
  if (!(await rateLimit(db, `login:ip:${meta.ip}`, 20, 15 * 60))) {
    return { ok: false, error: "Too many attempts. Wait 15 minutes and try again." };
  }
  const [user] = await db.select().from(users).where(eq(users.email, email));
  if (!user) {
    await verifyPassword(password, "scrypt$32768$AAAAAAAAAAAAAAAAAAAAAA==$" + "A".repeat(86) + "=="); // even out timing
    return { ok: false, error: generic };
  }
  if (user.lockedUntil && user.lockedUntil > new Date()) {
    return { ok: false, error: "This account is locked for a few minutes after too many attempts." };
  }
  if (!(await verifyPassword(password, user.passwordHash))) {
    const failed = user.failedLogins + 1;
    await db
      .update(users)
      .set({
        failedLogins: failed >= LOCK_AFTER ? 0 : failed,
        lockedUntil: failed >= LOCK_AFTER ? new Date(Date.now() + LOCK_MINUTES * 60_000) : null,
      })
      .where(eq(users.id, user.id));
    await audit(db, null, { type: "user", id: String(user.id) }, "login.failed", email);
    return { ok: false, error: generic };
  }
  const [membership] = await db
    .select()
    .from(memberships)
    .where(eq(memberships.userId, user.id))
    .orderBy(sql`case ${memberships.role} when 'owner' then 0 when 'admin' then 1 when 'editor' then 2 else 3 end`)
    .limit(1);
  if (!membership) return { ok: false, error: "This account is not part of any organization." };

  const token = randomToken(32);
  await db.insert(sessions).values({
    id: sha256(token),
    userId: user.id,
    organizationId: membership.organizationId,
    expiresAt: new Date(Date.now() + SESSION_DAYS * 86_400_000),
    userAgent: meta.userAgent.slice(0, 300),
  });
  await db.update(users).set({ failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() }).where(eq(users.id, user.id));
  await audit(db, membership.organizationId, { type: "user", id: String(user.id) }, "login.succeeded", email);
  return { ok: true, token };
}

export async function validateSession(db: Db, token: string | undefined): Promise<SessionContext | null> {
  if (!token || token.length > 200) return null;
  const id = sha256(token);
  const [row] = await db
    .select({ session: sessions, user: users, organization: organizations, role: memberships.role })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .innerJoin(organizations, eq(organizations.id, sessions.organizationId))
    .innerJoin(
      memberships,
      and(eq(memberships.userId, sessions.userId), eq(memberships.organizationId, sessions.organizationId)),
    )
    .where(and(eq(sessions.id, id), gt(sessions.expiresAt, new Date())));
  if (!row) return null;
  return {
    user: { id: row.user.id, email: row.user.email, name: row.user.name },
    organization: row.organization,
    role: row.role,
    sessionId: id,
  };
}

export async function destroySession(db: Db, token: string | undefined): Promise<void> {
  if (!token) return;
  await db.delete(sessions).where(eq(sessions.id, sha256(token)));
}

export async function purgeExpiredSessions(db: Db): Promise<number> {
  const rows = await query<{ id: string }>(db, sql`delete from sessions where expires_at < now() returning id`);
  return rows.length;
}

export function hasRole(role: Role, minimum: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minimum];
}
