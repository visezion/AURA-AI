import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb } from "./db";
import type { Db } from "@/db";
import { auditLog, sessions, users } from "@/db/schema";
import {
  beginTotpSetup,
  confirmTotpSetup,
  createFirstOwner,
  disableTotp,
  login,
  twoFactorStatus,
  verifySecondFactor,
} from "@/server/auth-core";
import { decryptSecret } from "@/server/crypto";
import {
  base32Decode,
  base32Encode,
  checkTotp,
  generateRecoveryCodes,
  hotp,
  otpauthUri,
  resetTotpReplayState,
  totpCode,
  verifyTotpOnce,
} from "@/server/totp";

const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890"));
const PASSWORD = "a-very-good-password-1";
let ipSeq = 0;
const meta = () => ({ ip: `10.1.0.${++ipSeq}`, userAgent: "vitest" });

describe("TOTP primitives (RFC 4648 / 6238)", () => {
  it("base32 round-trips and matches known vectors", () => {
    expect(base32Encode(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
    expect(base32Decode("MZXW6YTBOI").toString()).toBe("foobar");
    expect(base32Decode("mzxw 6ytb-oi==").toString()).toBe("foobar");
    expect(() => base32Decode("0189")).toThrow();
  });

  it("matches the RFC 6238 SHA-1 test vectors (last 6 digits)", () => {
    const secret = base32Decode(RFC_SECRET);
    for (const [t, code] of [
      [59, "287082"],
      [1111111109, "081804"],
      [1111111111, "050471"],
      [1234567890, "005924"],
      [2000000000, "279037"],
    ] as const) {
      expect(hotp(secret, Math.floor(t / 30))).toBe(code);
    }
  });

  it("accepts +-1 step and rejects +-2", () => {
    const now = 1_700_000_000_000;
    const at = (d: number) => totpCode(RFC_SECRET, now + d * 30_000);
    expect(checkTotp(RFC_SECRET, at(0), now)).not.toBeNull();
    expect(checkTotp(RFC_SECRET, at(-1), now)).not.toBeNull();
    expect(checkTotp(RFC_SECRET, at(1), now)).not.toBeNull();
    expect(checkTotp(RFC_SECRET, at(-2), now)).toBeNull();
    expect(checkTotp(RFC_SECRET, at(2), now)).toBeNull();
    expect(checkTotp(RFC_SECRET, "12345", now)).toBeNull();
    expect(checkTotp(RFC_SECRET, "abcdef", now)).toBeNull();
  });

  it("rejects a replayed step", () => {
    resetTotpReplayState();
    const now = Date.now();
    const code = totpCode(RFC_SECRET, now);
    expect(verifyTotpOnce(7, RFC_SECRET, code, now)).toBe(true);
    expect(verifyTotpOnce(7, RFC_SECRET, code, now)).toBe(false);
    expect(verifyTotpOnce(8, RFC_SECRET, code, now)).toBe(true); // other user is unaffected
  });

  it("builds an otpauth URI with issuer AURA", () => {
    const uri = otpauthUri("ABCDEFGH", "me@example.com");
    expect(uri).toMatch(/^otpauth:\/\/totp\/AURA:me%40example\.com\?/);
    expect(uri).toContain("secret=ABCDEFGH");
    expect(uri).toContain("issuer=AURA");
  });

  it("generates 10 distinct recovery codes", () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    expect(codes[0]).toMatch(/^[a-z0-9]{5}-[a-z0-9]{5}$/);
  });
});

describe("two-factor sign-in", () => {
  let db: Db;
  let close: () => Promise<void>;
  let userId: number;
  let orgId: number;
  let email: string;
  let secret = "";
  let recovery: string[] = [];

  beforeAll(async () => {
    ({ db, close } = await createTestDb());
    const r = await createFirstOwner(db, { email: "mfa@example.com", name: "Mfa", password: PASSWORD, organizationName: "Mfa Org" });
    userId = r.userId;
    orgId = r.organizationId;
    email = "mfa@example.com";
  });
  afterAll(() => close());
  beforeEach(() => resetTotpReplayState());

  it("logs in without a second factor while 2FA is off", async () => {
    const r = await login(db, email, PASSWORD, meta());
    expect(r.ok).toBe(true);
  });

  it("setup stores the secret encrypted and does not enable until a code is confirmed", async () => {
    const begun = await beginTotpSetup(db, userId);
    secret = begun.secret;
    expect(begun.uri).toContain(secret);
    const [u] = await db.select().from(users).where(eq(users.id, userId));
    expect(u.totpSecret).toBeTruthy();
    expect(u.totpSecret).not.toContain(secret);
    expect(decryptSecret(u.totpSecret!)).toBe(secret);
    expect(u.totpEnabledAt).toBeNull();
    expect((await twoFactorStatus(db, userId)).enabled).toBe(false);
    expect((await login(db, email, PASSWORD, meta())).ok).toBe(true); // still password-only

    const bad = await confirmTotpSetup(db, userId, orgId, "000000");
    expect(bad.ok).toBe(false);
  });

  it("enables with a valid code and returns recovery codes (stored hashed)", async () => {
    const r = await confirmTotpSetup(db, userId, orgId, totpCode(secret));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    recovery = r.recoveryCodes;
    expect(recovery).toHaveLength(10);
    const [u] = await db.select().from(users).where(eq(users.id, userId));
    expect(u.totpEnabledAt).toBeTruthy();
    expect(u.recoveryCodes).toHaveLength(10);
    for (const c of recovery) expect(JSON.stringify(u.recoveryCodes)).not.toContain(c);
    const log = await db.select().from(auditLog).where(eq(auditLog.action, "mfa.enabled"));
    expect(log).toHaveLength(1);
    expect(JSON.stringify(log)).not.toContain(secret);
  });

  it("password alone no longer creates a session", async () => {
    const before = (await db.select().from(sessions)).length;
    const r = await login(db, email, PASSWORD, meta());
    expect(r.ok).toBe(false);
    expect(!r.ok && r.mfaUserId).toBe(userId);
    expect((await db.select().from(sessions)).length).toBe(before);
  });

  it("creates the session only with a valid, unused code", async () => {
    const m = meta();
    const now = Date.now();
    // the setup code used the current step; the next step is still within the window
    const code = totpCode(secret, now + 30_000);
    const ok = await verifySecondFactor(db, userId, code, m);
    expect(ok.ok).toBe(true);
    const replay = await verifySecondFactor(db, userId, code, m);
    expect(replay.ok).toBe(false);
    const wrong = await verifySecondFactor(db, userId, "123456", m);
    expect(wrong.ok).toBe(false);
  });

  it("accepts a recovery code once", async () => {
    const m = meta();
    const first = await verifySecondFactor(db, userId, recovery[0]!.toUpperCase(), m);
    expect(first.ok).toBe(true);
    const again = await verifySecondFactor(db, userId, recovery[0]!, m);
    expect(again.ok).toBe(false);
    expect((await twoFactorStatus(db, userId)).recoveryCodesLeft).toBe(9);
  });

  it("rate limits attempts and counts failures toward lockout", async () => {
    const m = { ip: "10.9.9.9", userAgent: "vitest" };
    await db.update(users).set({ failedLogins: 0, lockedUntil: null }).where(eq(users.id, userId));
    const results: boolean[] = [];
    for (let i = 0; i < 9; i++) results.push((await verifySecondFactor(db, userId, "000000", m)).ok);
    expect(results.every((r) => !r)).toBe(true);
    const [u] = await db.select().from(users).where(eq(users.id, userId));
    expect(u.failedLogins).toBeGreaterThan(0);
    // the per-account limiter (10 per 15 min, some already spent above) eventually blocks even a right code
    let blocked = false;
    for (let i = 0; i < 12 && !blocked; i++) {
      const r = await verifySecondFactor(db, userId, totpCode(secret, Date.now() + 30_000 * (i % 2)), { ip: `10.8.8.${i}`, userAgent: "v" });
      if (!r.ok && /Too many|locked/.test(r.error)) blocked = true;
    }
    expect(blocked).toBe(true);
  });

  it("turning it off needs the password and a code", async () => {
    await db.update(users).set({ failedLogins: 0, lockedUntil: null }).where(eq(users.id, userId));
    expect((await disableTotp(db, userId, orgId, "wrong-password-123", recovery[1]!)).ok).toBe(false);
    expect((await disableTotp(db, userId, orgId, PASSWORD, "000000")).ok).toBe(false);
    const ok = await disableTotp(db, userId, orgId, PASSWORD, recovery[1]!);
    expect(ok.ok).toBe(true);
    const [u] = await db.select().from(users).where(eq(users.id, userId));
    expect(u.totpSecret).toBeNull();
    expect(u.totpEnabledAt).toBeNull();
    expect(u.recoveryCodes).toEqual([]);
    expect((await db.select().from(auditLog).where(eq(auditLog.action, "mfa.disabled"))).length).toBe(1);
    expect((await login(db, email, PASSWORD, meta())).ok).toBe(true);
  });
});
