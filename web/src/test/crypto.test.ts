import { describe, expect, it } from "vitest";
import "./db";
import { decryptSecret, encryptSecret, hashPassword, maskSecret, verifyPassword } from "@/server/crypto";

describe("secret encryption", () => {
  it("round-trips and uses a fresh IV each time", () => {
    const a = encryptSecret("sk-live-123");
    const b = encryptSecret("sk-live-123");
    expect(a).not.toBe(b);
    expect(a.startsWith("v1:")).toBe(true);
    expect(a).not.toContain("sk-live-123");
    expect(decryptSecret(a)).toBe("sk-live-123");
    expect(decryptSecret(b)).toBe("sk-live-123");
  });

  it("round-trips unicode", () => {
    expect(decryptSecret(encryptSecret("pässwörd ✓ 日本"))).toBe("pässwörd ✓ 日本");
  });

  it("rejects tampered ciphertext, tag and bad formats", () => {
    const [v, iv, tag, data] = encryptSecret("secret").split(":");
    const flipped = Buffer.from(data, "base64");
    flipped[0] ^= 0xff;
    expect(() => decryptSecret([v, iv, tag, flipped.toString("base64")].join(":"))).toThrow();
    const badTag = Buffer.from(tag, "base64");
    badTag[0] ^= 0x01;
    expect(() => decryptSecret([v, iv, badTag.toString("base64"), data].join(":"))).toThrow();
    expect(() => decryptSecret("garbage")).toThrow(/format/);
    expect(() => decryptSecret(["v2", iv, tag, data].join(":"))).toThrow();
  });

  it("masks secrets", () => {
    expect(maskSecret("abcdefgh")).toBe("••••efgh");
    expect(maskSecret("abc")).toBe("••••");
  });
});

describe("passwords", () => {
  it("verifies the right password and rejects the wrong one", async () => {
    const hash = await hashPassword("correct horse battery");
    expect(hash.startsWith("scrypt$")).toBe(true);
    expect(await verifyPassword("correct horse battery", hash)).toBe(true);
    expect(await verifyPassword("wrong horse battery", hash)).toBe(false);
  });

  it("salts hashes and rejects malformed stored values", async () => {
    const [a, b] = await Promise.all([hashPassword("same-password-1"), hashPassword("same-password-1")]);
    expect(a).not.toBe(b);
    expect(await verifyPassword("x", "not-a-hash")).toBe(false);
    expect(await verifyPassword("x", "bcrypt$1$2$3")).toBe(false);
  });
});
