import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb } from "./db";
import type { Db } from "@/db";
import { sessions, users } from "@/db/schema";
import {
  checkSetupToken,
  createFirstOwner,
  destroySession,
  ensureSetupToken,
  login,
  validatePasswordStrength,
  validateSession,
} from "@/server/auth-core";
import { sha256 } from "@/server/crypto";

const meta = { ip: "1.2.3.4", userAgent: "vitest" };
const PASSWORD = "a-very-good-password-1";
let db: Db;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());

describe("auth flow", () => {
  it("setup token is accepted, others rejected", async () => {
    const token = await ensureSetupToken(db);
    expect(token).toBeTruthy();
    expect(await checkSetupToken(db, token!)).toBe(true);
    expect(await checkSetupToken(db, `  ${token}  `)).toBe(true);
    expect(await checkSetupToken(db, "wrong")).toBe(false);
    expect(await checkSetupToken(db, "")).toBe(false);
  });

  it("creates the first owner exactly once", async () => {
    const r = await createFirstOwner(db, { email: "Owner@Example.com", name: "Owner", password: PASSWORD, organizationName: "Acme" });
    expect(r.userId).toBeGreaterThan(0);
    await expect(
      createFirstOwner(db, { email: "two@example.com", name: "Two", password: PASSWORD, organizationName: "Other" }),
    ).rejects.toThrow(/already exists/);
    // setup token is consumed and no more are issued
    expect(await ensureSetupToken(db)).toBeNull();
    expect(await checkSetupToken(db, "anything")).toBe(false);
  });

  it("logs in, resolves the session, and destroys it", async () => {
    const res = await login(db, " OWNER@example.com ", PASSWORD, meta);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const ctx = await validateSession(db, res.token);
    expect(ctx).not.toBeNull();
    expect(ctx!.user.email).toBe("owner@example.com");
    expect(ctx!.role).toBe("owner");
    expect(ctx!.organization.name).toBe("Acme");
    expect(await validateSession(db, undefined)).toBeNull();
    expect(await validateSession(db, "nope")).toBeNull();
    expect(await validateSession(db, "x".repeat(300))).toBeNull();

    await destroySession(db, res.token);
    expect(await validateSession(db, res.token)).toBeNull();
  });

  it("rejects expired sessions", async () => {
    const res = await login(db, "owner@example.com", PASSWORD, meta);
    if (!res.ok) throw new Error("login failed");
    expect(await validateSession(db, res.token)).not.toBeNull();
    await db.update(sessions).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(sessions.id, sha256(res.token)));
    expect(await validateSession(db, res.token)).toBeNull();
  });

  it("returns the same generic error for wrong password and unknown user", async () => {
    const wrong = await login(db, "owner@example.com", "not-the-password-1", { ...meta, ip: "9.9.9.1" });
    const unknown = await login(db, "ghost@example.com", "not-the-password-1", { ...meta, ip: "9.9.9.1" });
    expect(wrong).toEqual({ ok: false, error: "Email or password is not right." });
    expect(unknown).toEqual(wrong);
  });

  it("locks the account after 8 failures, even for the right password", async () => {
    const m = { ...meta, ip: "9.9.9.2" };
    for (let i = 0; i < 8; i++) {
      const r = await login(db, "owner@example.com", "bad-password-123", m);
      expect(r.ok).toBe(false);
    }
    const [u] = await db.select().from(users).where(eq(users.email, "owner@example.com"));
    expect(u.lockedUntil).not.toBeNull();
    expect(u.lockedUntil!.getTime()).toBeGreaterThan(Date.now());
    const locked = await login(db, "owner@example.com", PASSWORD, m);
    expect(locked.ok).toBe(false);
    if (!locked.ok) expect(locked.error).toMatch(/locked/);
  });
});

describe("validatePasswordStrength", () => {
  it("enforces length, charset and max", () => {
    expect(validatePasswordStrength("short1!")).toMatch(/12/);
    expect(validatePasswordStrength("onlylettersandmore")).toMatch(/Mix/);
    expect(validatePasswordStrength("123456789012345")).toMatch(/Mix/);
    expect(validatePasswordStrength("a".repeat(150) + "1".repeat(60))).toMatch(/too long/);
    expect(validatePasswordStrength("letters-and-1-number")).toBeNull();
    expect(validatePasswordStrength("password with spaces")).toBeNull();
  });
});
