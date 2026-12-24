import crypto from "node:crypto";
import { readSecretEnv } from "../crypto";

function key(): string {
  const k = readSecretEnv("AURA_SECRET_KEY");
  if (k) return k;
  if (process.env.NODE_ENV === "production") throw new Error("AURA_SECRET_KEY is required.");
  return "aura-dev-unsubscribe-key";
}

const mac = (id: number) => crypto.createHmac("sha256", key()).update(`business-unsubscribe:${id}`).digest("base64url").slice(0, 24);

/** Self-verifying unsubscribe token for one outreach message: "<id base36>.<HMAC>". No database lookup is needed to validate it. */
export function unsubscribeToken(messageId: number): string {
  return `${messageId.toString(36)}.${mac(messageId)}`;
}

/** The outreach message id inside a valid token, or null. */
export function verifyUnsubscribeToken(token: string): number | null {
  const m = /^([0-9a-z]{1,10})\.([A-Za-z0-9_-]{24})$/.exec(token);
  if (!m) return null;
  const id = parseInt(m[1]!, 36);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const a = Buffer.from(m[2]!);
  const b = Buffer.from(mac(id));
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? id : null;
}
