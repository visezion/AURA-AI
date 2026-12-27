import crypto from "node:crypto";
import { Transform, type TransformCallback } from "node:stream";

/**
 * The .aura migration file: everything one server needs to become another (database, generated files, the server's
 * secret key), encrypted with a passphrase the owner chooses.
 *
 * Outer layer (streamed, so files of any size never sit in memory):
 *   header  "AURAMIG1" | logN r p 0 (4 bytes) | salt (16) | nonce prefix (8)
 *   frames  uint32 length | uint8 final | ciphertext | GCM tag (16)
 * AES-256-GCM with a scrypt key. Each frame's nonce is the prefix plus its index, and its additional data binds the
 * header, the index and the final flag, so frames cannot be reordered, dropped or cut off without the check failing.
 *
 * Inner layer (the plaintext): named entries, each a run of uint32-length data frames ending with length 0;
 * the list ends with a zero-length name. Entries are produced as streams, so their sizes need not be known first.
 */
export const BUNDLE_MAGIC = Buffer.from("AURAMIG1", "ascii");
const HEADER_LEN = 8 + 4 + 16 + 8;
const FRAME_HEAD = 5;
const TAG_LEN = 16;
export const CHUNK_BYTES = 1 << 20;
export const MIN_PASSPHRASE = 12;
const DEFAULT_LOG_N = 16;
const R = 8;
const P = 1;

export class BundleError extends Error {}

const WRONG = "The passphrase is wrong, or the file is damaged.";

export function passphraseProblem(passphrase: string): string | null {
  if (passphrase.length < MIN_PASSPHRASE) return `Use a passphrase of at least ${MIN_PASSPHRASE} characters.`;
  if (passphrase.length > 1024) return "That passphrase is too long.";
  return null;
}

function deriveKey(passphrase: string, salt: Buffer, logN: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    crypto.scrypt(passphrase.normalize("NFKC"), salt, 32, { N: 2 ** logN, r, p, maxmem: 512 * 1024 * 1024 }, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

const nonceFor = (prefix: Buffer, index: number) => {
  const n = Buffer.alloc(12);
  prefix.copy(n, 0);
  n.writeUInt32BE(index, 8);
  return n;
};
const aadFor = (header: Buffer, index: number, final: boolean) => {
  const tail = Buffer.alloc(5);
  tail.writeUInt32BE(index, 0);
  tail[4] = final ? 1 : 0;
  return Buffer.concat([header, tail]);
};

/** Encrypting stream: write the plaintext in, read the .aura bytes out. `logN` is lowered only by tests. */
export async function createEncryptor(passphrase: string, opts: { logN?: number } = {}): Promise<Transform> {
  const problem = passphraseProblem(passphrase);
  if (problem) throw new BundleError(problem);
  const logN = opts.logN ?? DEFAULT_LOG_N;
  const salt = crypto.randomBytes(16);
  const prefix = crypto.randomBytes(8);
  const header = Buffer.concat([BUNDLE_MAGIC, Buffer.from([logN, R, P, 0]), salt, prefix]);
  const key = await deriveKey(passphrase, salt, logN, R, P);
  let index = 0;
  let pending: Buffer[] = [];
  let pendingLen = 0;
  let headerSent = false;

  const frame = (plain: Buffer, final: boolean): Buffer => {
    if (index >= 0xffffffff) throw new BundleError("The backup is too large.");
    const cipher = crypto.createCipheriv("aes-256-gcm", key, nonceFor(prefix, index));
    cipher.setAAD(aadFor(header, index, final));
    const data = Buffer.concat([cipher.update(plain), cipher.final()]);
    const head = Buffer.alloc(FRAME_HEAD);
    head.writeUInt32BE(data.length, 0);
    head[4] = final ? 1 : 0;
    index++;
    return Buffer.concat([head, data, cipher.getAuthTag()]);
  };

  return new Transform({
    transform(chunk: Buffer, _enc, cb: TransformCallback) {
      try {
        if (!headerSent) {
          this.push(header);
          headerSent = true;
        }
        pending.push(chunk);
        pendingLen += chunk.length;
        while (pendingLen > CHUNK_BYTES) {
          const all = Buffer.concat(pending);
          this.push(frame(all.subarray(0, CHUNK_BYTES), false));
          const rest = all.subarray(CHUNK_BYTES);
          pending = [rest];
          pendingLen = rest.length;
        }
        cb();
      } catch (e) {
        cb(e as Error);
      }
    },
    flush(cb: TransformCallback) {
      try {
        if (!headerSent) this.push(header);
        this.push(frame(Buffer.concat(pending), true));
        cb();
      } catch (e) {
        cb(e as Error);
      }
    },
  });
}

/** Decrypting stream: write the .aura bytes in, read the plaintext out. Fails on a wrong passphrase, tampering or a cut-off file. */
export function createDecryptor(passphrase: string): Transform {
  let buf: Buffer = Buffer.alloc(0);
  let header: Buffer | null = null;
  let key: Buffer | null = null;
  let prefix: Buffer | null = null;
  let index = 0;
  let done = false;

  const step = async (push: (b: Buffer) => void) => {
    if (!header) {
      if (buf.length < HEADER_LEN) return false;
      const h = buf.subarray(0, HEADER_LEN);
      if (!h.subarray(0, 8).equals(BUNDLE_MAGIC)) throw new BundleError("This is not an Aura backup file (.aura).");
      const [logN, r, p] = [h[8]!, h[9]!, h[10]!];
      if (logN < 10 || logN > 20 || r < 1 || r > 16 || p < 1 || p > 4) throw new BundleError("This backup file uses settings this version cannot read.");
      header = Buffer.from(h);
      prefix = Buffer.from(h.subarray(28, 36));
      key = await deriveKey(passphrase, Buffer.from(h.subarray(12, 28)), logN, r, p);
      buf = buf.subarray(HEADER_LEN);
      return true;
    }
    if (done) {
      if (buf.length) throw new BundleError(WRONG);
      return false;
    }
    if (buf.length < FRAME_HEAD) return false;
    const len = buf.readUInt32BE(0);
    const final = buf[4] === 1;
    if (len > CHUNK_BYTES || buf[4]! > 1) throw new BundleError(WRONG);
    if (buf.length < FRAME_HEAD + len + TAG_LEN) return false;
    const decipher = crypto.createDecipheriv("aes-256-gcm", key!, nonceFor(prefix!, index));
    decipher.setAAD(aadFor(header, index, final));
    decipher.setAuthTag(buf.subarray(FRAME_HEAD + len, FRAME_HEAD + len + TAG_LEN));
    let plain: Buffer;
    try {
      plain = Buffer.concat([decipher.update(buf.subarray(FRAME_HEAD, FRAME_HEAD + len)), decipher.final()]);
    } catch {
      throw new BundleError(WRONG);
    }
    buf = buf.subarray(FRAME_HEAD + len + TAG_LEN);
    index++;
    if (final) done = true;
    if (plain.length) push(plain);
    return true;
  };

  return new Transform({
    transform(chunk: Buffer, _enc, cb: TransformCallback) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      (async () => {
        while (await step((b) => this.push(b)));
      })().then(() => cb(), (e) => cb(e as Error));
    },
    flush(cb: TransformCallback) {
      (async () => {
        while (await step((b) => this.push(b)));
        if (!header) throw new BundleError("This is not an Aura backup file (.aura).");
        if (!done) throw new BundleError("The backup file is incomplete (the download or upload was cut off).");
      })().then(() => cb(), (e) => cb(e as Error));
    },
  });
}

/* ------------------------------------------------------------------ inner layer ------------------------------------------------------------------ */

export type BundleEntry = { name: string; source: Buffer | AsyncIterable<Buffer | Uint8Array | string> };

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n, 0);
  return b;
};

/** The plaintext stream for a list of entries (feed it to createEncryptor). */
export async function* entriesStream(entries: BundleEntry[]): AsyncGenerator<Buffer> {
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    if (!name.length || name.length > 255) throw new BundleError("Bad entry name");
    yield Buffer.concat([Buffer.from([0, name.length]), name]);
    const parts: AsyncIterable<Buffer | Uint8Array | string> = Buffer.isBuffer(e.source) ? (async function* () { yield e.source as Buffer; })() : e.source;
    for await (const part of parts) {
      const b = Buffer.isBuffer(part) ? part : Buffer.from(part as Uint8Array | string);
      for (let i = 0; i < b.length; i += CHUNK_BYTES) {
        const piece = b.subarray(i, i + CHUNK_BYTES);
        yield Buffer.concat([u32(piece.length), piece]);
      }
    }
    yield u32(0);
  }
  yield Buffer.from([0, 0]);
}

/** Reads exact byte counts from a stream of chunks. */
class ByteReader {
  private buf: Buffer = Buffer.alloc(0);
  private it: AsyncIterator<Buffer | Uint8Array | string>;
  constructor(src: AsyncIterable<Buffer | Uint8Array | string>) {
    this.it = src[Symbol.asyncIterator]();
  }
  async read(n: number): Promise<Buffer> {
    while (this.buf.length < n) {
      const r = await this.it.next();
      if (r.done) throw new BundleError("The backup file is incomplete.");
      const b = Buffer.isBuffer(r.value) ? r.value : Buffer.from(r.value as Uint8Array);
      this.buf = this.buf.length ? Buffer.concat([this.buf, b]) : b;
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }
  async end(): Promise<void> {
    if (this.buf.length) throw new BundleError("Unexpected data at the end of the backup.");
    const r = await this.it.next();
    if (!r.done) throw new BundleError("Unexpected data at the end of the backup.");
  }
}

export type EntrySink = { write: (chunk: Buffer) => Promise<void> | void; close: () => Promise<void> | void };

/**
 * Reads the entries of a decrypted bundle. `open(name)` returns where an entry's bytes go, or null to refuse the entry
 * (which fails the read: unknown entries are not silently skipped).
 */
export async function readEntries(src: AsyncIterable<Buffer | Uint8Array | string>, open: (name: string) => Promise<EntrySink | null> | EntrySink | null): Promise<string[]> {
  const r = new ByteReader(src);
  const names: string[] = [];
  for (;;) {
    const len = (await r.read(2)).readUInt16BE(0);
    if (len === 0) break;
    if (len > 255) throw new BundleError("The backup file is damaged.");
    const name = (await r.read(len)).toString("utf8");
    if (names.includes(name)) throw new BundleError(`The backup has "${name}" twice.`);
    const sink = await open(name);
    if (!sink) throw new BundleError(`The backup contains an unexpected part: ${name}`);
    names.push(name);
    for (;;) {
      const n = (await r.read(4)).readUInt32BE(0);
      if (n === 0) break;
      if (n > CHUNK_BYTES) throw new BundleError("The backup file is damaged.");
      await sink.write(await r.read(n));
    }
    await sink.close();
  }
  await r.end();
  return names;
}
