import crypto from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  exportFileInfo,
  exportStream,
  localMigrations,
  operationInProgress,
  prepareRestore,
  readMigrateStatus,
  requestExport,
  saveUpload,
  startRestore,
  unsafeTarEntry,
} from "@/server/migrate";
import { BundleError, CHUNK_BYTES, createDecryptor, createEncryptor, entriesStream, readEntries } from "@/server/migrate/bundle";
import { requestUpdate } from "@/server/updates";

const PASS = "correct horse battery staple";
const FAST = { logN: 10 }; // scrypt cost lowered for tests only

async function collect(stream: AsyncIterable<Buffer | Uint8Array | string>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const c of stream) parts.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
  return Buffer.concat(parts);
}

async function seal(entries: Parameters<typeof entriesStream>[0], pass = PASS): Promise<Buffer> {
  const enc = await createEncryptor(pass, FAST);
  return collect(Readable.from(entriesStream(entries)).pipe(enc));
}

async function open(file: Buffer, pass = PASS): Promise<Record<string, Buffer>> {
  const out: Record<string, Buffer[]> = {};
  const dec = Readable.from([file]).pipe(createDecryptor(pass));
  await readEntries(dec, (name) => {
    out[name] = [];
    return { write: (b) => void out[name]!.push(Buffer.from(b)), close: () => {} };
  });
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, Buffer.concat(v)]));
}

describe("migration bundle format", () => {
  it("round-trips entries larger than one frame, including streamed ones", async () => {
    const big = crypto.randomBytes(CHUNK_BYTES * 2 + 12345);
    const file = await seal([
      { name: "meta.json", source: Buffer.from('{"a":1}') },
      { name: "db.dump", source: big },
      { name: "assets.tar", source: (async function* () { yield Buffer.from("one"); yield Buffer.from("two"); })() },
    ]);
    expect(file.subarray(0, 8).toString()).toBe("AURAMIG1");
    expect(file.includes(big.subarray(0, 64))).toBe(false); // encrypted
    const got = await open(file);
    expect(got["meta.json"]!.toString()).toBe('{"a":1}');
    expect(got["db.dump"]!.equals(big)).toBe(true);
    expect(got["assets.tar"]!.toString()).toBe("onetwo");
  });

  it("refuses a wrong passphrase, a changed byte, a cut-off file and other files", async () => {
    const file = await seal([{ name: "db.dump", source: crypto.randomBytes(5000) }]);
    await expect(open(file, "a different passphrase")).rejects.toThrow(/passphrase is wrong/);
    const tampered = Buffer.from(file);
    tampered[tampered.length - 30] ^= 1;
    await expect(open(tampered)).rejects.toBeInstanceOf(BundleError);
    await expect(open(file.subarray(0, file.length - 20))).rejects.toThrow(/incomplete|damaged|wrong/);
    await expect(open(Buffer.from("PK\u0003\u0004 not a backup at all, a zip file"))).rejects.toThrow(/not an Aura backup/);
    await expect(createEncryptor("short", FAST)).rejects.toThrow(/at least 12/);
  });

  it("a bundle cut exactly at a frame boundary is still refused (the final frame is required)", async () => {
    const file = await seal([{ name: "db.dump", source: crypto.randomBytes(CHUNK_BYTES + 10) }]);
    const firstFrameEnd = 36 + 5 + CHUNK_BYTES + 16;
    await expect(open(file.subarray(0, firstFrameEnd))).rejects.toThrow(/incomplete/);
  });

  it("only plain files under assets/ may be unpacked", () => {
    expect(unsafeTarEntry(["assets/", "assets/1/abc.png"], ["drwxr-xr-x 0/0 0 assets/", "-rw-r--r-- 0/0 3 assets/1/abc.png"])).toBeNull();
    expect(unsafeTarEntry(["./assets/1/a.png"], [])).toBeNull();
    expect(unsafeTarEntry(["assets/../../etc/passwd"], [])).toBe("assets/../../etc/passwd");
    expect(unsafeTarEntry(["/etc/passwd"], [])).toBe("/etc/passwd");
    expect(unsafeTarEntry(["other/file"], [])).toBe("other/file");
    expect(unsafeTarEntry(["assets/x"], ["lrwxrwxrwx 0/0 0 assets/x -> /etc"])).toMatch(/^lrwx/);
  });
});

describe("moving a server: export, upload, restore", () => {
  let root: string;
  const saved = { ...process.env };

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "aura-migrate-"));
    process.env.AURA_UPDATE_DIR = path.join(root, "update");
    process.env.AURA_DATA_DIR = path.join(root, "old-data");
    process.env.AURA_SECRET_KEY = "old-server-key-0123456789abcdefghijklmnopqrstuvwxyz+/=";
    await fs.mkdir(process.env.AURA_UPDATE_DIR, { recursive: true });
    await fs.writeFile(path.join(process.env.AURA_UPDATE_DIR, "updater-installed"), "now");
  });
  afterEach(async () => {
    process.env = { ...saved };
    await fs.rm(root, { recursive: true, force: true });
  });

  const mig = () => path.join(process.env.AURA_UPDATE_DIR!, "migrate");

  it("asks the host for a dump through request.json, one operation at a time", async () => {
    expect(await requestExport("owner@example.com")).toEqual({ ok: true });
    const req = JSON.parse(await fs.readFile(path.join(process.env.AURA_UPDATE_DIR!, "request.json"), "utf8"));
    expect(req).toMatchObject({ action: "export", requestedBy: "owner@example.com" });
    expect((await readMigrateStatus()).state).toBe("requested");
    expect(await operationInProgress()).toMatch(/backup is being made/);
    expect((await requestExport("owner@example.com")).ok).toBe(false);
    const upd = await requestUpdate("v9.9.9", "owner@example.com", (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch);
    expect(upd.ok).toBe(false);
  });

  it("downloads everything as one encrypted file and restores it on a fresh server", async () => {
    // Old server: a dump from the host and two generated files.
    const dump = crypto.randomBytes(300_000);
    await fs.mkdir(path.join(mig(), "export"), { recursive: true });
    await fs.writeFile(path.join(mig(), "export", "db.dump"), dump);
    const png = crypto.randomBytes(2000);
    const sha = crypto.createHash("sha256").update(png).digest("hex");
    await fs.mkdir(path.join(process.env.AURA_DATA_DIR!, "assets", "1"), { recursive: true });
    await fs.writeFile(path.join(process.env.AURA_DATA_DIR!, "assets", "1", `${sha}.png`), png);
    await fs.writeFile(path.join(process.env.AURA_DATA_DIR!, "assets", "1", `${"b".repeat(64)}.vtt`), "WEBVTT");

    const { stream, filename } = await exportStream(PASS, ["Visezion"], FAST);
    expect(filename).toMatch(/^aura-backup-\d{8}-\d{4}\.aura$/);
    const file = await collect(stream);
    expect(file.includes(Buffer.from("old-server-key"))).toBe(false);
    const bundlePath = path.join(root, filename);
    await fs.writeFile(bundlePath, file);

    // New server: empty data folder, different key; the owner uploads the file.
    process.env.AURA_DATA_DIR = path.join(root, "new-data");
    process.env.AURA_SECRET_KEY = "new-server-key-zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz";
    const up = await saveUpload(createReadStream(bundlePath));
    expect(up).toEqual({ ok: true, size: file.length });

    await expect(prepareRestore("not the passphrase!", "owner@example.com")).rejects.toThrow(/passphrase is wrong/);
    expect(await fs.readdir(path.join(mig(), "import")).catch(() => [])).toEqual([]); // nothing left behind

    const meta = await prepareRestore(PASS, "owner@example.com");
    expect(meta).toMatchObject({ app: "aura", organizations: ["Visezion"], hasAssets: true, migrations: localMigrations() });
    const imp = path.join(mig(), "import");
    expect((await fs.readFile(path.join(imp, "db.dump"))).equals(dump)).toBe(true);
    expect(await fs.readFile(path.join(imp, "secret.key"), "utf8")).toBe("old-server-key-0123456789abcdefghijklmnopqrstuvwxyz+/=");
    expect(JSON.parse(await fs.readFile(path.join(imp, "meta.json"), "utf8"))).not.toHaveProperty("secretKey");
    expect((await fs.readFile(path.join(root, "new-data", "assets", "1", `${sha}.png`))).equals(png)).toBe(true);
    expect(await fs.readFile(path.join(root, "new-data", "assets", "1", `${"b".repeat(64)}.vtt`), "utf8")).toBe("WEBVTT");
    await expect(fs.access(path.join(mig(), "upload.aura"))).rejects.toThrow(); // upload removed once unpacked

    // The host is asked to swap the database and key.
    const req = JSON.parse(await fs.readFile(path.join(process.env.AURA_UPDATE_DIR!, "request.json"), "utf8"));
    expect(req).toMatchObject({ action: "restore", requestedBy: "owner@example.com" });
    expect(await readMigrateStatus()).toMatchObject({ op: "restore", state: "requested" });
  });

  it("refuses a backup from a newer Aura before anything changes", async () => {
    const meta = { format: 1, app: "aura", version: "v9.0.0", migrations: localMigrations() + 5, createdAt: "", databaseAt: "", organizations: [], hasAssets: false, secretKey: "k".repeat(40) };
    const file = await seal([
      { name: "meta.json", source: Buffer.from(JSON.stringify(meta)) },
      { name: "db.dump", source: Buffer.from("x") },
    ]);
    await saveUpload(Readable.from([file]));
    await expect(prepareRestore(PASS, "me")).rejects.toThrow(/newer Aura \(v9\.0\.0\)/);
    await expect(fs.access(path.join(process.env.AURA_UPDATE_DIR!, "request.json"))).rejects.toThrow();
  });

  it("refuses uploads that are not backups, and restores without an upload", async () => {
    expect(await saveUpload(Readable.from([Buffer.from("hello world, this is not it")]))).toEqual({ ok: false, message: "This is not an Aura backup file (.aura)." });
    expect(await startRestore(PASS, "me")).toEqual({ ok: false, message: "Upload the backup file first." });
    expect((await startRestore("short", "me")).ok).toBe(false);
  });

  it("a wrong passphrase in the background check ends as a clear failure", async () => {
    const file = await seal([{ name: "meta.json", source: Buffer.from("{}") }]);
    await saveUpload(Readable.from([file]));
    expect(await startRestore("a wrong passphrase!!", "me")).toEqual({ ok: true });
    for (let i = 0; i < 50 && (await readMigrateStatus()).state === "running"; i++) await new Promise((r) => setTimeout(r, 100));
    expect(await readMigrateStatus()).toMatchObject({ op: "restore", state: "failed", message: "The passphrase is wrong, or the file is damaged." });
  });

  it("drops a dump that waited more than a day", async () => {
    await fs.mkdir(path.join(mig(), "export"), { recursive: true });
    await fs.writeFile(path.join(mig(), "export", "db.dump"), "dump");
    expect(await exportFileInfo()).toMatchObject({ size: 4 });
    expect(await exportFileInfo(Date.now() + 25 * 3600_000)).toBeNull();
    await expect(fs.access(path.join(mig(), "export", "db.dump"))).rejects.toThrow();
  });
});

describe("who may move a server", () => {
  it("only the owner of the first organization (made at setup)", async () => {
    const { createTestDb, makeOrg } = await import("./db");
    const { isServerOwner, organizationNames, pauseAllOrganizations } = await import("@/server/migrate");
    const { organizations } = await import("@/db/schema");
    const { db, close } = await createTestDb();
    try {
      const first = await makeOrg(db, { name: "First" });
      const second = await makeOrg(db, { name: "Second" });
      expect(await isServerOwner(db, { role: "owner", organization: { id: first.id } })).toBe(true);
      expect(await isServerOwner(db, { role: "admin", organization: { id: first.id } })).toBe(false);
      expect(await isServerOwner(db, { role: "owner", organization: { id: second.id } })).toBe(false);
      expect(await organizationNames(db)).toEqual(["First", "Second"]);
      await pauseAllOrganizations(db);
      expect((await db.select({ paused: organizations.paused }).from(organizations)).every((o) => o.paused)).toBe(true);
    } finally {
      await close();
    }
  });

  it("the upload route bypasses the proxy (which cuts bodies at 10 MB); the others do not", async () => {
    const { config } = await import("@/proxy");
    const re = new RegExp(`^${config.matcher[0]}$`);
    expect(re.test("/api/migrate/upload")).toBe(false);
    expect(re.test("/api/migrate/download")).toBe(true);
    expect(re.test("/settings/backup")).toBe(true);
  });
});
