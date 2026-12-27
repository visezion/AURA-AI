import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * AES-256-GCM encryption for provider API keys and connector secrets.
 * Production requires AURA_SECRET_KEY (32+ random characters). Development without it creates
 * a local key file under .data/ so encrypted values survive restarts.
 */
let cachedKey: Buffer | null = null;

/** Reads NAME, or the file named by NAME_FILE (Docker/Kubernetes secrets); the file wins. Trims whitespace. */
export function readSecretEnv(name: string): string | undefined {
  const file = process.env[`${name}_FILE`];
  if (file) {
    try {
      const value = fs.readFileSync(file, "utf8").trim();
      if (value) return value;
    } catch (err) {
      throw new Error(`${name}_FILE is set but ${file} cannot be read: ${(err as Error).message}`);
    }
  }
  return process.env[name] || undefined;
}

/**
 * The server's secret key as configured (AURA_SECRET_KEY, its _FILE, or the development key file). Only the
 * migration export reads it directly, to carry it inside the passphrase-encrypted backup to the next server.
 */
export function secretKeyMaterial(): string {
  let secret = readSecretEnv("AURA_SECRET_KEY");
  if (!secret) {
    if (process.env.NODE_ENV === "production" && process.env.AURA_ALLOW_DEV_SECRET !== "true") {
      throw new Error("AURA_SECRET_KEY is not set. Refusing to store or read credentials without it.");
    }
    const file = path.join(process.cwd(), ".data", "dev-secret.key");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString("base64"), { mode: 0o600 });
    secret = fs.readFileSync(file, "utf8").trim();
  }
  if (secret.length < 32) throw new Error("AURA_SECRET_KEY must be at least 32 characters.");
  return secret;
}

function loadKey(): Buffer {
  if (cachedKey) return cachedKey;
  const secret = secretKeyMaterial();
  cachedKey = crypto.createHash("sha256").update(`aura-v1:${secret}`).digest();
  return cachedKey;
}

export function encryptSecret(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", loadKey(), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${data.toString("base64")}`;
}

export function decryptSecret(payload: string): string {
  const [v, iv, tag, data] = payload.split(":");
  if (v !== "v1" || !iv || !tag || !data) throw new Error("Unrecognised secret format");
  const decipher = crypto.createDecipheriv("aes-256-gcm", loadKey(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
}

/** Shows only the last 4 characters, for settings screens. */
export function maskSecret(plain: string): string {
  return plain.length <= 4 ? "••••" : `••••${plain.slice(-4)}`;
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

export function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  return new Promise((resolve, reject) =>
    crypto.scrypt(password, salt, 64, SCRYPT, (err, key) =>
      err ? reject(err) : resolve(`scrypt$${SCRYPT.N}$${salt.toString("base64")}$${key.toString("base64")}`),
    ),
  );
}

export function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, n, saltB64, keyB64] = stored.split("$");
  if (alg !== "scrypt" || !n || !saltB64 || !keyB64) return Promise.resolve(false);
  const expected = Buffer.from(keyB64, "base64");
  return new Promise((resolve, reject) =>
    crypto.scrypt(password, Buffer.from(saltB64, "base64"), expected.length, { ...SCRYPT, N: Number(n) }, (err, key) =>
      err ? reject(err) : resolve(crypto.timingSafeEqual(key, expected)),
    ),
  );
}
