import crypto from "node:crypto";
import { sha256 } from "./crypto";

/**
 * Two-factor sign-in (TOTP, RFC 6238): HMAC-SHA1, 6 digits, 30 second steps, +-1 step tolerance.
 * Built on node:crypto only. Secrets are never logged; callers store them with encryptSecret().
 */
export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_WINDOW = 1;
export const RECOVERY_CODE_COUNT = 10;

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Lenient: ignores spaces, dashes and case. Throws on characters outside the base32 alphabet. */
export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[\s-]/g, "").replace(/=+$/, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error("Invalid base32 character.");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A fresh 160-bit secret, base32 encoded (32 characters). */
export function generateTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

export function hotp(secret: Buffer, counter: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac("sha1", secret).update(msg).digest();
  const offset = h[h.length - 1]! & 0xf;
  const bin = ((h[offset]! & 0x7f) << 24) | (h[offset + 1]! << 16) | (h[offset + 2]! << 8) | h[offset + 3]!;
  return String(bin % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, "0");
}

export const totpStep = (nowMs = Date.now()): number => Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);

export function totpCode(secretBase32: string, nowMs = Date.now()): string {
  return hotp(base32Decode(secretBase32), totpStep(nowMs));
}

const safeEq = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Returns the matching time step, or null. `afterStep` rejects steps at or before one already used
 * (replay protection). Every candidate is compared so timing does not reveal which step matched.
 */
export function checkTotp(secretBase32: string, codeRaw: string, nowMs = Date.now(), afterStep = -1): number | null {
  const code = codeRaw.replace(/\s/g, "");
  if (!/^\d{6}$/.test(code)) return null;
  const secret = base32Decode(secretBase32);
  const now = totpStep(nowMs);
  let hit: number | null = null;
  for (let d = -TOTP_WINDOW; d <= TOTP_WINDOW; d++) {
    const step = now + d;
    if (safeEq(hotp(secret, step), code) && step > afterStep && hit === null) hit = step;
  }
  return hit;
}

/**
 * Last accepted step per user, kept in memory (the schema has no column for it). A restart or a second
 * web replica forgets it, so replay protection is per process; the 30 s window keeps the exposure small.
 */
const lastUsed = new Map<number, number>();

export function verifyTotpOnce(userId: number, secretBase32: string, code: string, nowMs = Date.now()): boolean {
  const step = checkTotp(secretBase32, code, nowMs, lastUsed.get(userId) ?? -1);
  if (step === null) return false;
  lastUsed.set(userId, step);
  return true;
}

export function resetTotpReplayState(): void {
  lastUsed.clear();
}

export function otpauthUri(secretBase32: string, account: string, issuer = "AURA"): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const q = new URLSearchParams({ secret: secretBase32, issuer, algorithm: "SHA1", digits: String(TOTP_DIGITS), period: String(TOTP_STEP_SECONDS) });
  return `otpauth://totp/${label}?${q}`;
}

/** Ten one-time codes like "k3f9a-82hd1". Only their hashes are stored. */
export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  const chars = "abcdefghjkmnpqrstuvwxyz23456789";
  return Array.from({ length: count }, () => {
    const b = crypto.randomBytes(10);
    const s = Array.from(b, (x) => chars[x % chars.length]).join("");
    return `${s.slice(0, 5)}-${s.slice(5)}`;
  });
}

export const normalizeRecoveryCode = (c: string) => c.toLowerCase().replace(/[\s-]/g, "");
export const hashRecoveryCode = (c: string) => sha256(`recovery:${normalizeRecoveryCode(c)}`);
