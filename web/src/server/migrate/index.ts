import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable, pipeline } from "node:stream";
import { pipeline as pipelineAsync } from "node:stream/promises";
import { asc } from "drizzle-orm";
import type { Db } from "@/db";
import { organizations, type Role } from "@/db/schema";
import { runAsSystem } from "@/db/tenant";
import { dataDir } from "@/server/creative/storage";
import { secretKeyMaterial } from "@/server/crypto";
import { currentVersion, readUpdateStatus, updateDir, updaterReady } from "@/server/updates";
import { BUNDLE_MAGIC, BundleError, createDecryptor, createEncryptor, entriesStream, passphraseProblem, readEntries, type BundleEntry, type EntrySink } from "./bundle";

/**
 * Moving Aura to another server (Settings > Backup & move). The containers have no Docker access, so the work is split:
 *  - Export: the host's updater (scripts/migrate-host.sh, started through request.json like an update) runs pg_dump into
 *    the shared folder; the app then streams one encrypted .aura file: that dump, the generated files (/data/assets)
 *    and the server's secret key, so saved account keys and signed unsubscribe links keep working on the new server.
 *  - Restore: the owner uploads the file to the new server. The app checks the passphrase and every part, unpacks the
 *    files, and asks the host to replace the database and adopt the old key. The host saves a safety copy first and
 *    puts everything back if the restored server does not come up healthy.
 */
export const MIGRATE_FORMAT = 1;
export type MigrateOp = "export" | "restore";
export type MigrateState = "idle" | "requested" | "running" | "ready" | "succeeded" | "failed";
export type MigrateStatus = {
  op?: MigrateOp;
  state: MigrateState;
  message?: string;
  requestedBy?: string;
  startedAt?: string;
  finishedAt?: string;
  updatedAt?: string;
  /** Who wrote the status: the app (checking an upload) or the host (dump, restore). */
  by?: "app" | "host";
};
export type BundleMeta = {
  format: number;
  app: "aura";
  version: string;
  migrations: number;
  createdAt: string;
  databaseAt: string;
  organizations: string[];
  hasAssets: boolean;
  secretKey: string;
};
export type Result = { ok: true } | { ok: false; message: string };

export const migrateDir = () => path.join(updateDir(), "migrate");
const statusFile = () => path.join(migrateDir(), "status.json");
export const exportDumpPath = () => path.join(migrateDir(), "export", "db.dump");
export const uploadPath = () => path.join(migrateDir(), "upload.aura");
export const importDir = () => path.join(migrateDir(), "import");

/** A check of an upload that stopped reporting progress this long ago was cut off by a restart. */
const STALE_APP_MS = 10 * 60_000;
/** A dump left in the shared folder is deleted after a day; make a fresh one to download again. */
const EXPORT_TTL_MS = 24 * 3600_000;
/** Characters the host can write into web/.env without quoting (Compose interpolates $, and # starts a comment). */
const KEY_RE = /^[A-Za-z0-9+/=._~:@%^,!-]{32,512}$/;

const readJson = async <T,>(file: string): Promise<T | null> => {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
};

async function writeAtomic(file: string, body: string, mode = 0o644): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, body, { mode });
  await fs.rename(tmp, file);
}

/** Status writes run one after another, so a late progress update never overwrites a newer state. */
let statusChain: Promise<void> = Promise.resolve();
function writeStatus(st: MigrateStatus): Promise<void> {
  const body = `${JSON.stringify({ ...st, by: "app", updatedAt: new Date().toISOString() })}\n`;
  const next = statusChain.then(() => writeAtomic(statusFile(), body));
  statusChain = next.catch(() => {});
  return next;
}

/** Migrations shipped with this build (drizzle/meta/_journal.json). A backup with more comes from a newer Aura. */
export function localMigrations(): number {
  try {
    const j = JSON.parse(readFileSync(path.join(process.cwd(), "drizzle", "meta", "_journal.json"), "utf8")) as { entries?: unknown[] };
    return j.entries?.length ?? 0;
  } catch {
    return 0;
  }
}

/** Progress of the current or last backup or restore. */
export async function readMigrateStatus(): Promise<MigrateStatus> {
  const req = await readJson<{ action?: string; requestedBy?: string; requestedAt?: string }>(path.join(updateDir(), "request.json"));
  if (req?.action === "export" || req?.action === "restore") {
    return {
      op: req.action,
      state: "requested",
      requestedBy: req.requestedBy,
      startedAt: req.requestedAt,
      message: req.action === "export" ? "Waiting for the server to start the backup" : "Waiting for the server to replace the database",
    };
  }
  const st = await readJson<MigrateStatus>(statusFile());
  if (!st?.state) return { state: "idle" };
  if (st.by === "app" && st.state === "running" && Date.now() - Date.parse(st.updatedAt ?? st.startedAt ?? "") > STALE_APP_MS) {
    return { ...st, state: "failed", message: "Checking the uploaded file was interrupted (Aura restarted). Start the restore again." };
  }
  return st;
}

/** Why a new backup, restore or update cannot start now, or null. */
export async function operationInProgress(): Promise<string | null> {
  const [u, m] = await Promise.all([readUpdateStatus(), readMigrateStatus()]);
  if (u.state === "requested" || u.state === "running") return "An update is being installed. Try again when it has finished.";
  if (m.state === "requested" || m.state === "running") return m.op === "export" ? "A backup is being made right now." : "A restore is in progress.";
  try {
    await fs.access(path.join(updateDir(), "request.json"));
    return "The server is busy with another request. Try again in a minute.";
  } catch {
    return null;
  }
}

async function writeRequest(action: MigrateOp, requestedBy: string): Promise<void> {
  const body = JSON.stringify({ action, requestedBy: requestedBy.slice(0, 120), requestedAt: new Date().toISOString() });
  const tmp = path.join(updateDir(), `.request-${process.pid}.tmp`);
  await fs.writeFile(tmp, `${body}\n`, { mode: 0o640 });
  await fs.rename(tmp, path.join(updateDir(), "request.json")); // the host's path unit starts on this file
}

/** Asks the host for a fresh database dump. */
export async function requestExport(requestedBy: string): Promise<Result> {
  const ready = await updaterReady();
  if (!ready.ok) return { ok: false, message: ready.why! };
  const busy = await operationInProgress();
  if (busy) return { ok: false, message: busy };
  await writeRequest("export", requestedBy);
  return { ok: true };
}

/** The dump waiting to be downloaded, if any (deleted after a day). */
export async function exportFileInfo(now = Date.now()): Promise<{ size: number; createdAt: string } | null> {
  try {
    const st = await fs.stat(exportDumpPath());
    if (!st.isFile() || st.size === 0) return null;
    if (now - st.mtimeMs > EXPORT_TTL_MS) {
      await fs.rm(exportDumpPath(), { force: true });
      return null;
    }
    return { size: st.size, createdAt: st.mtime.toISOString() };
  } catch {
    return null;
  }
}

/** tar in the container (busybox); on a Windows development machine the built-in bsdtar, which understands C:\ paths. */
const tarBin = () => process.env.AURA_TAR || (process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar");

/** `tar -c` of dir/name as a stream; fails the stream when tar does. */
async function* tarCreate(cwd: string, name: string): AsyncGenerator<Buffer> {
  const child = spawn(tarBin(), ["-cf", "-", "-C", cwd, name], { stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  child.stderr.on("data", (d: Buffer) => (err = (err + d.toString()).slice(-500)));
  const exited = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  let finished = false;
  try {
    for await (const chunk of child.stdout) yield chunk as Buffer;
    const code = await exited;
    finished = true;
    if (code !== 0) throw new Error(`Packing the generated files failed: ${err.trim() || `tar exited with ${code}`}`);
  } finally {
    if (!finished) child.kill();
  }
}

/** Runs a short command and returns its output; throws with its error text when it fails. */
function run(cmd: string, args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
      if (out.length > 64 * 1024 * 1024) child.kill();
    });
    child.stderr.on("data", (d: Buffer) => (err = (err + d.toString()).slice(-800)));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(err.trim() || `${cmd} exited with ${code}`))));
  });
}

/**
 * The encrypted .aura stream for the dump in the shared folder plus the generated files and the secret key.
 * `logN` is lowered only by tests.
 */
export async function exportStream(passphrase: string, orgNames: string[], opts: { logN?: number } = {}): Promise<{ stream: Readable; filename: string }> {
  const dump = await exportFileInfo();
  if (!dump) throw new BundleError("There is no backup to download. Press Make backup first.");
  const assetsDir = path.join(dataDir(), "assets");
  const hasAssets = await fs
    .readdir(assetsDir)
    .then((names) => names.length > 0)
    .catch(() => false);
  const meta: BundleMeta = {
    format: MIGRATE_FORMAT,
    app: "aura",
    version: currentVersion(),
    migrations: localMigrations(),
    createdAt: new Date().toISOString(),
    databaseAt: dump.createdAt,
    organizations: orgNames.slice(0, 50),
    hasAssets,
    secretKey: secretKeyMaterial(),
  };
  const entries: BundleEntry[] = [
    { name: "meta.json", source: Buffer.from(JSON.stringify(meta)) },
    { name: "db.dump", source: createReadStream(exportDumpPath()) as AsyncIterable<Buffer> },
  ];
  if (hasAssets) entries.push({ name: "assets.tar", source: tarCreate(dataDir(), "assets") });
  const enc = await createEncryptor(passphrase, opts);
  const stream = pipeline(Readable.from(entriesStream(entries)), enc, () => {});
  return { stream, filename: `aura-backup-${meta.createdAt.slice(0, 16).replace(/[-:]/g, "").replace("T", "-")}.aura` };
}

/** Saves an uploaded .aura file in the shared folder (streamed to disk, any size). */
export async function saveUpload(body: AsyncIterable<Uint8Array> | Readable): Promise<{ ok: true; size: number } | { ok: false; message: string }> {
  const busy = await operationInProgress();
  if (busy) return { ok: false, message: busy };
  await fs.mkdir(migrateDir(), { recursive: true });
  const partial = `${uploadPath()}.partial`;
  let size = 0;
  try {
    await pipelineAsync(
      body,
      async function* (src: AsyncIterable<Uint8Array>) {
        for await (const chunk of src) {
          size += chunk.length;
          yield chunk;
        }
      },
      createWriteStream(partial, { mode: 0o600 }),
    );
    const fh = await fs.open(partial, "r");
    const head = Buffer.alloc(BUNDLE_MAGIC.length);
    await fh.read(head, 0, head.length, 0);
    await fh.close();
    if (!head.equals(BUNDLE_MAGIC)) {
      await fs.rm(partial, { force: true });
      return { ok: false, message: "This is not an Aura backup file (.aura)." };
    }
    await fs.rename(partial, uploadPath());
    return { ok: true, size };
  } catch (e) {
    await fs.rm(partial, { force: true });
    return { ok: false, message: `The upload did not complete: ${(e as Error).message}` };
  }
}

export async function uploadInfo(): Promise<{ size: number; uploadedAt: string } | null> {
  try {
    const st = await fs.stat(uploadPath());
    return { size: st.size, uploadedAt: st.mtime.toISOString() };
  } catch {
    return null;
  }
}

function parseMeta(buf: Buffer): BundleMeta {
  let m: Partial<BundleMeta>;
  try {
    m = JSON.parse(buf.toString("utf8")) as Partial<BundleMeta>;
  } catch {
    throw new BundleError("The backup file is damaged.");
  }
  if (m.app !== "aura" || m.format !== MIGRATE_FORMAT) throw new BundleError("This file was made by a version of Aura whose backups this server cannot read.");
  if (typeof m.migrations !== "number" || m.migrations > localMigrations()) {
    throw new BundleError(`This backup comes from a newer Aura (${String(m.version ?? "unknown")}). Update this server first in Settings › Updates, then restore.`);
  }
  if (typeof m.secretKey !== "string" || !KEY_RE.test(m.secretKey)) {
    throw new BundleError("The old server's secret key cannot be set automatically. Set AURA_SECRET_KEY in web/.env on this server to the old value by hand, then restore.");
  }
  return m as BundleMeta;
}

function fileSink(file: string, opened: { destroy: () => void }[]): EntrySink {
  const ws = createWriteStream(file, { mode: 0o600 });
  opened.push(ws);
  let failed: Error | null = null;
  ws.on("error", (e) => (failed = e));
  return {
    write: (chunk) =>
      new Promise<void>((resolve, reject) => {
        if (failed) return reject(failed);
        if (ws.write(chunk)) resolve();
        else ws.once("drain", () => (failed ? reject(failed) : resolve()));
      }),
    close: () =>
      new Promise<void>((resolve, reject) => {
        if (failed) return reject(failed);
        ws.end(() => (failed ? reject(failed) : resolve()));
      }),
  };
}

/** Only plain files and folders under assets/, nothing absolute, no "..", no links. */
export function unsafeTarEntry(names: string[], verbose: string[]): string | null {
  for (const raw of names) {
    const n = raw.replace(/^\.\//, "").replace(/\/$/, "");
    if (!n) continue;
    if (n.startsWith("/") || n.includes("\\") || /^[A-Za-z]:/.test(n) || n.split("/").includes("..")) return raw;
    if (n !== "assets" && !n.startsWith("assets/")) return raw;
  }
  for (const line of verbose) {
    const t = line.trim();
    if (t && !/^[-d]/.test(t)) return t;
  }
  return null;
}

async function unpackAssets(tarFile: string): Promise<number> {
  // The archive is named relative to its folder: GNU tar reads "C:..." as a remote host.
  const [cwd, name] = [path.dirname(tarFile), path.basename(tarFile)];
  const lines = async (args: string[]) => (await run(tarBin(), args, cwd)).split(/\r?\n/).filter(Boolean);
  const names = await lines(["-tf", name]);
  const verbose = await lines(["-tvf", name]);
  const bad = unsafeTarEntry(names, verbose);
  if (bad) throw new BundleError(`The backup's files contain an entry that is not allowed: ${bad.slice(0, 120)}`);
  await fs.mkdir(dataDir(), { recursive: true });
  await run(tarBin(), ["-xf", name, "-C", dataDir()], cwd);
  return names.filter((n) => !n.endsWith("/")).length;
}

/**
 * Checks and unpacks the uploaded file, then asks the host to replace the database. Runs in the background after
 * startRestore (exported for tests). Wrong passphrases and damaged or too-new files stop here, before anything changes.
 */
export async function prepareRestore(passphrase: string, requestedBy: string, opts: { requestHost?: boolean } = {}): Promise<BundleMeta> {
  const startedAt = new Date().toISOString();
  const base = { op: "restore" as const, requestedBy, startedAt };
  const dir = importDir();
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const opened: { destroy: () => void }[] = [];
  try {
    const total = (await fs.stat(uploadPath())).size || 1;
    let processed = 0;
    let lastReport = 0;
    let reporting = true; // progress stops once the file is read, before the states that follow
    const src = createReadStream(uploadPath());
    opened.push(src);
    src.on("data", (c) => {
      processed += c.length;
      if (reporting && Date.now() - lastReport > 2000) {
        lastReport = Date.now();
        void writeStatus({ ...base, state: "running", message: `Checking and unpacking the backup (${Math.min(99, Math.floor((processed / total) * 100))}%)` }).catch(() => {});
      }
    });
    const plain = pipeline(src, createDecryptor(passphrase), () => {});
    let meta: BundleMeta | null = null;
    const metaParts: Buffer[] = [];
    let metaLen = 0;
    const names = await readEntries(plain, (name) => {
      if (name === "meta.json") {
        return {
          write: (b) => {
            metaLen += b.length;
            if (metaLen > 1024 * 1024) throw new BundleError("The backup file is damaged.");
            metaParts.push(b);
          },
          close: () => {
            meta = parseMeta(Buffer.concat(metaParts));
          },
        };
      }
      if (name === "db.dump" || name === "assets.tar") {
        if (!meta) throw new BundleError("The backup file is damaged.");
        return fileSink(path.join(dir, name), opened);
      }
      return null;
    });
    reporting = false;
    const m = meta as BundleMeta | null;
    if (!m || !names.includes("db.dump")) throw new BundleError("The backup file has no database in it.");

    let files = 0;
    if (names.includes("assets.tar")) {
      const unpacking = { ...base, state: "running" as const, message: "Unpacking the generated pictures and videos" };
      await writeStatus(unpacking);
      // Keep the status fresh while tar works: a large media library takes longer than the stale limit.
      const alive = setInterval(() => void writeStatus(unpacking).catch(() => {}), 30_000);
      try {
        files = await unpackAssets(path.join(dir, "assets.tar"));
      } finally {
        clearInterval(alive);
      }
      await fs.rm(path.join(dir, "assets.tar"), { force: true });
    }
    const { secretKey, ...info } = m;
    await fs.writeFile(path.join(dir, "secret.key"), secretKey, { mode: 0o600 });
    await fs.writeFile(path.join(dir, "meta.json"), `${JSON.stringify({ ...info, files })}\n`, { mode: 0o600 });
    await fs.rm(uploadPath(), { force: true });
    if (opts.requestHost !== false) {
      await writeStatus({ ...base, state: "requested", message: "Waiting for the server to replace the database" });
      await writeRequest("restore", requestedBy);
    }
    return m;
  } catch (e) {
    for (const s of opened) s.destroy();
    await new Promise((r) => setTimeout(r, 50)); // let the handles close (Windows will not delete open files)
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

/** Starts checking the uploaded file; progress appears in readMigrateStatus. */
export async function startRestore(passphrase: string, requestedBy: string): Promise<Result> {
  const problem = passphraseProblem(passphrase);
  if (problem) return { ok: false, message: problem };
  const ready = await updaterReady();
  if (!ready.ok) return { ok: false, message: ready.why! };
  const busy = await operationInProgress();
  if (busy) return { ok: false, message: busy };
  if (!(await uploadInfo())) return { ok: false, message: "Upload the backup file first." };
  const base = { op: "restore" as const, requestedBy, startedAt: new Date().toISOString() };
  await writeStatus({ ...base, state: "running", message: "Checking the backup file" });
  void prepareRestore(passphrase, requestedBy).catch(async (e: unknown) => {
    const message = e instanceof BundleError ? e.message : `The backup could not be unpacked: ${(e as Error).message}`;
    await writeStatus({ ...base, state: "failed", finishedAt: new Date().toISOString(), message }).catch(() => {});
  });
  return { ok: true };
}

/**
 * Backups hold every organization on the server and its secret key, so only the owner of the server's first
 * organization (the account made at first-time setup) may make or restore them.
 */
export async function isServerOwner(db: Db, session: { role: Role; organization: { id: number } }): Promise<boolean> {
  if (session.role !== "owner") return false;
  const [first] = await runAsSystem(async () => await db.select({ id: organizations.id }).from(organizations).orderBy(asc(organizations.id)).limit(1));
  return first?.id === session.organization.id;
}

export async function organizationNames(db: Db): Promise<string[]> {
  const rows = await runAsSystem(async () => await db.select({ name: organizations.name }).from(organizations).orderBy(asc(organizations.id)));
  return rows.map((r) => r.name);
}

/** After the download: stops agents and posting on this (old) server, so the two servers never both publish. */
export async function pauseAllOrganizations(db: Db): Promise<void> {
  await runAsSystem(async () => await db.update(organizations).set({ paused: true }));
}
