import { and, eq, gt, ne, sql } from "drizzle-orm";
import { query, type Db } from "@/db";
import { runAsSystem } from "@/db/tenant";
import { appSettings, memberships, organizations, sessions, users, type Role } from "@/db/schema";
import { audit } from "./audit";
import { decryptSecret, encryptSecret, hashPassword, randomToken, sha256, verifyPassword } from "./crypto";
import { rateLimit } from "./rate-limit";
import { generateRecoveryCodes, generateTotpSecret, hashRecoveryCode, otpauthUri, verifyTotpOnce } from "./totp";

/** Absolute lifetime of a session, from sign-in. */
export const SESSION_DAYS = 14;
/** A session unused for this long is dead (sliding window, capped by the absolute lifetime). */
export const SESSION_IDLE_DAYS = 7;
const TOUCH_AFTER_MS = 60 * 60_000;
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

async function userCountImpl(db: Db): Promise<number> {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(users);
  return row.n;
}

/**
 * One-time setup token that must be presented to create the first owner. It is printed to the
 * server log on start-up (or taken from AURA_SETUP_TOKEN) so a stranger cannot claim a fresh install.
 */
async function ensureSetupTokenImpl(db: Db): Promise<string | null> {
  if ((await userCount(db)) > 0) return null;
  const token = process.env.AURA_SETUP_TOKEN || randomToken(18);
  await db
    .insert(appSettings)
    .values({ key: "setup_token_hash", value: sha256(token) })
    .onConflictDoUpdate({ target: appSettings.key, set: { value: sha256(token), updatedAt: new Date() } });
  return token;
}

async function checkSetupTokenImpl(db: Db, token: string): Promise<boolean> {
  const [row] = await db.select().from(appSettings).where(eq(appSettings.key, "setup_token_hash"));
  return Boolean(row && token && row.value === sha256(token.trim()));
}

/** Creates the first owner. Existing (pre-login) data belongs to the default organization, which they own. */
async function createFirstOwnerImpl(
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

/** `mfaUserId` is set when the password was right but a second factor is still required (no session exists yet). */
export type LoginResult = { ok: true; token: string } | { ok: false; error: string; mfaUserId?: number };

async function loginImpl(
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
    await recordFailure(db, user, "login.failed");
    return { ok: false, error: generic };
  }
  if (user.totpEnabledAt && user.totpSecret) {
    // Password is right; the session is only created after the second factor (see verifySecondFactor).
    return { ok: false, error: "", mfaUserId: user.id };
  }
  return createSessionFor(db, user, meta);
}

async function createSessionFor(
  db: Db,
  user: typeof users.$inferSelect,
  meta: { userAgent: string },
): Promise<LoginResult> {
  const email = user.email;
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
    expiresAt: new Date(Date.now() + SESSION_IDLE_DAYS * 86_400_000),
    userAgent: meta.userAgent.slice(0, 300),
  });
  await db.update(users).set({ failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() }).where(eq(users.id, user.id));
  await audit(db, membership.organizationId, { type: "user", id: String(user.id) }, "login.succeeded", email);
  return { ok: true, token };
}

async function recordFailure(db: Db, user: typeof users.$inferSelect, action: string): Promise<void> {
  const failed = user.failedLogins + 1;
  await db
    .update(users)
    .set({
      failedLogins: failed >= LOCK_AFTER ? 0 : failed,
      lockedUntil: failed >= LOCK_AFTER ? new Date(Date.now() + LOCK_MINUTES * 60_000) : null,
    })
    .where(eq(users.id, user.id));
  await audit(db, null, { type: "user", id: String(user.id) }, action, user.email);
}

/** Consumes a recovery code atomically (a code can be used once even under concurrent requests). */
async function consumeRecoveryCode(db: Db, user: typeof users.$inferSelect, code: string): Promise<boolean> {
  const hash = hashRecoveryCode(code);
  if (!user.recoveryCodes.includes(hash)) return false;
  const next = user.recoveryCodes.filter((h) => h !== hash);
  const rows = await db
    .update(users)
    .set({ recoveryCodes: next })
    .where(and(eq(users.id, user.id), sql`${users.recoveryCodes} = ${JSON.stringify(user.recoveryCodes)}::jsonb`))
    .returning({ id: users.id });
  return rows.length === 1;
}

/** Checks a TOTP code (once per time step) or, failing that, a recovery code (consumed). */
async function checkSecondFactor(db: Db, user: typeof users.$inferSelect, code: string): Promise<"totp" | "recovery" | null> {
  if (!user.totpSecret) return null;
  if (verifyTotpOnce(user.id, decryptSecret(user.totpSecret), code)) return "totp";
  if (code.replace(/[\s-]/g, "").length >= 8 && (await consumeRecoveryCode(db, user, code))) return "recovery";
  return null;
}

/**
 * Second step of sign-in. Attempts are rate limited per account and per address, and wrong codes count
 * toward the same lockout as wrong passwords. Creates the session only when the code is valid.
 */
async function verifySecondFactorImpl(
  db: Db,
  userId: number,
  codeRaw: string,
  meta: { ip: string; userAgent: string },
): Promise<LoginResult> {
  const generic = "That code is not right.";
  const code = codeRaw.trim().slice(0, 40);
  if (!(await rateLimit(db, `mfa:ip:${meta.ip}`, 30, 15 * 60)) || !(await rateLimit(db, `mfa:user:${userId}`, 10, 15 * 60))) {
    return { ok: false, error: "Too many attempts. Wait 15 minutes and try again." };
  }
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  if (!user || !user.totpEnabledAt || !user.totpSecret) return { ok: false, error: "Start signing in again." };
  if (user.lockedUntil && user.lockedUntil > new Date()) {
    return { ok: false, error: "This account is locked for a few minutes after too many attempts." };
  }
  const how = await checkSecondFactor(db, user, code);
  if (!how) {
    await recordFailure(db, user, "login.mfa_failed");
    return { ok: false, error: generic };
  }
  const result = await createSessionFor(db, user, meta);
  if (result.ok && how === "recovery") {
    const [m] = await db.select().from(memberships).where(eq(memberships.userId, user.id)).limit(1);
    await audit(db, m?.organizationId ?? null, { type: "user", id: String(user.id) }, "mfa.recovery_code_used", user.email);
  }
  return result;
}

export type TwoFactorStatus = { enabled: boolean; recoveryCodesLeft: number };

export async function twoFactorStatus(db: Db, userId: number): Promise<TwoFactorStatus> {
  const [u] = await db.select().from(users).where(eq(users.id, userId));
  return { enabled: Boolean(u?.totpEnabledAt && u.totpSecret), recoveryCodesLeft: u?.recoveryCodes.length ?? 0 };
}

/** Generates and stores (encrypted) a new secret, not enabled yet. Returns it once for display. */
export async function beginTotpSetup(db: Db, userId: number): Promise<{ secret: string; uri: string }> {
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  if (!user) throw new Error("User not found.");
  if (user.totpEnabledAt) throw new Error("Two-factor sign-in is already on. Turn it off first to set up a new device.");
  const secret = generateTotpSecret();
  await db.update(users).set({ totpSecret: encryptSecret(secret), totpEnabledAt: null, recoveryCodes: [] }).where(eq(users.id, userId));
  return { secret, uri: otpauthUri(secret, user.email) };
}

/** Confirms the first code, switches two-factor on and returns the one-time recovery codes (shown once). */
export async function confirmTotpSetup(
  db: Db,
  userId: number,
  organizationId: number,
  code: string,
): Promise<{ ok: true; recoveryCodes: string[] } | { ok: false; error: string }> {
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  if (!user?.totpSecret) return { ok: false, error: "Start the setup again." };
  if (user.totpEnabledAt) return { ok: false, error: "Two-factor sign-in is already on." };
  if (!verifyTotpOnce(userId, decryptSecret(user.totpSecret), code)) return { ok: false, error: "That code is not right. Check the time on your phone and try again." };
  const codes = generateRecoveryCodes();
  await db.update(users).set({ totpEnabledAt: new Date(), recoveryCodes: codes.map(hashRecoveryCode) }).where(eq(users.id, userId));
  await audit(db, organizationId, { type: "user", id: String(userId) }, "mfa.enabled", user.email);
  return { ok: true, recoveryCodes: codes };
}

/** Turning two-factor off needs the password and a current code (or a recovery code). */
export async function disableTotp(
  db: Db,
  userId: number,
  organizationId: number,
  password: string,
  code: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  if (!user?.totpEnabledAt) return { ok: false, error: "Two-factor sign-in is not on." };
  if (!(await verifyPassword(password, user.passwordHash))) return { ok: false, error: "Your password is not right." };
  if (!(await checkSecondFactor(db, user, code.trim().slice(0, 40)))) return { ok: false, error: "That code is not right." };
  await db.update(users).set({ totpSecret: null, totpEnabledAt: null, recoveryCodes: [] }).where(eq(users.id, userId));
  await audit(db, organizationId, { type: "user", id: String(userId) }, "mfa.disabled", user.email);
  return { ok: true };
}

async function validateSessionImpl(db: Db, token: string | undefined): Promise<SessionContext | null> {
  if (!token || token.length > 200) return null;
  const id = sha256(token);
  const now = new Date();
  const [row] = await db
    .select({ session: sessions, user: users, organization: organizations, role: memberships.role })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .innerJoin(organizations, eq(organizations.id, sessions.organizationId))
    .innerJoin(
      memberships,
      and(eq(memberships.userId, sessions.userId), eq(memberships.organizationId, sessions.organizationId)),
    )
    // expiresAt is the idle deadline (slides on use); createdAt + SESSION_DAYS is the absolute limit.
    .where(and(eq(sessions.id, id), gt(sessions.expiresAt, now)));
  if (!row) return null;
  const absoluteEnd = row.session.createdAt.getTime() + SESSION_DAYS * 86_400_000;
  if (absoluteEnd <= now.getTime()) {
    await db.delete(sessions).where(eq(sessions.id, id));
    return null;
  }
  const idleMs = SESSION_IDLE_DAYS * 86_400_000;
  // Refresh the idle window at most hourly to avoid a write on every request.
  if (row.session.expiresAt.getTime() - now.getTime() < idleMs - TOUCH_AFTER_MS) {
    await db
      .update(sessions)
      .set({ expiresAt: new Date(Math.min(now.getTime() + idleMs, absoluteEnd)) })
      .where(eq(sessions.id, id));
  }
  return {
    user: { id: row.user.id, email: row.user.email, name: row.user.name },
    organization: row.organization,
    role: row.role,
    sessionId: id,
  };
}

async function destroySessionImpl(db: Db, token: string | undefined): Promise<void> {
  if (!token) return;
  await db.delete(sessions).where(eq(sessions.id, sha256(token)));
}

async function purgeExpiredSessionsImpl(db: Db): Promise<number> {
  const rows = await query<{ id: string }>(db, sql`delete from sessions where expires_at < now() returning id`);
  return rows.length;
}

export function hasRole(role: Role, minimum: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minimum];
}

export type SessionInfo = { id: string; userAgent: string; createdAt: Date; lastSeenAt: Date; expiresAt: Date; current: boolean };

/** The user's active sessions across organizations (system context: a user may be signed in to several). */
export async function listSessions(db: Db, userId: number, currentSessionId: string): Promise<SessionInfo[]> {
  return runAsSystem(async () => {
    const rows = await db
      .select()
      .from(sessions)
      .where(and(eq(sessions.userId, userId), gt(sessions.expiresAt, new Date())))
      .orderBy(sql`${sessions.createdAt} desc`);
    const idleMs = SESSION_IDLE_DAYS * 86_400_000;
    return rows.map((r) => ({
      id: r.id,
      userAgent: r.userAgent,
      createdAt: r.createdAt,
      // The idle deadline slides with use, so last seen = deadline - idle window (never before creation).
      lastSeenAt: new Date(Math.max(r.createdAt.getTime(), r.expiresAt.getTime() - idleMs)),
      expiresAt: r.expiresAt,
      current: r.id === currentSessionId,
    }));
  });
}

/** Revokes one of the user's own sessions (never someone else's). Returns whether one was removed. */
export async function revokeSession(db: Db, userId: number, sessionId: string): Promise<boolean> {
  return runAsSystem(async () => {
    const rows = await db.delete(sessions).where(and(eq(sessions.userId, userId), eq(sessions.id, sessionId))).returning({ id: sessions.id });
    return rows.length > 0;
  });
}

/** Signs the user out everywhere except the current session. Returns how many were revoked. */
export async function revokeOtherSessions(db: Db, userId: number, keepSessionId: string): Promise<number> {
  return runAsSystem(async () => {
    const rows = await db
      .delete(sessions)
      .where(and(eq(sessions.userId, userId), ne(sessions.id, keepSessionId)))
      .returning({ id: sessions.id });
    return rows.length;
  });
}

// Entry points that run before a tenant is known (sign-in, setup, session lookup) or across organizations
// execute in system context, so they work with row-level security on.
export const userCount = (db: Db) => runAsSystem(() => userCountImpl(db));
export const ensureSetupToken = (db: Db) => runAsSystem(() => ensureSetupTokenImpl(db));
export const checkSetupToken = (db: Db, token: string) => runAsSystem(() => checkSetupTokenImpl(db, token));
export const createFirstOwner = (...a: Parameters<typeof createFirstOwnerImpl>) => runAsSystem(() => createFirstOwnerImpl(...a));
export const login = (...a: Parameters<typeof loginImpl>) => runAsSystem(() => loginImpl(...a));
export const verifySecondFactor = (...a: Parameters<typeof verifySecondFactorImpl>) => runAsSystem(() => verifySecondFactorImpl(...a));
export const validateSession = (db: Db, token: string | undefined) => runAsSystem(() => validateSessionImpl(db, token));
export const destroySession = (db: Db, token: string | undefined) => runAsSystem(() => destroySessionImpl(db, token));
export const purgeExpiredSessions = (db: Db) => runAsSystem(() => purgeExpiredSessionsImpl(db));
