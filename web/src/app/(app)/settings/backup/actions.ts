"use server";

import { z } from "zod";
import { getDb } from "@/db";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";
import { isServerOwner, requestExport, startRestore, type Result } from "@/server/migrate";
import { rateLimit } from "@/server/rate-limit";

async function owner() {
  const s = await requireSession("owner");
  const db = await getDb();
  if (!(await isServerOwner(db, s))) throw new Error("Only the server owner (the account made at first-time setup) can make or restore full backups.");
  return { s, db };
}

/** Asks the server for a fresh copy of the database, to download as a .aura file. */
export async function makeBackup(): Promise<Result> {
  const { s, db } = await owner();
  if (!(await rateLimit(db, `backup-make:${s.user.id}`, 6, 60 * 60))) return { ok: false, message: "Too many backups in a short time. Wait a while." };
  const r = await requestExport(s.user.email);
  if (r.ok) await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "system.backup.requested", "server");
  return r;
}

/** Checks the uploaded .aura file with its passphrase, then replaces everything on this server with it. */
export async function beginRestore(raw: unknown): Promise<Result> {
  const { s, db } = await owner();
  const input = z.object({ passphrase: z.string().max(1024), confirm: z.string() }).safeParse(raw);
  if (!input.success) return { ok: false, message: "Fill in the passphrase." };
  if (input.data.confirm.trim() !== "REPLACE") return { ok: false, message: 'Type REPLACE to confirm that everything on this server will be replaced.' };
  if (!(await rateLimit(db, `backup-restore:${s.user.id}`, 10, 60 * 60))) return { ok: false, message: "Too many attempts. Wait a while." };
  const r = await startRestore(input.data.passphrase, s.user.email);
  if (r.ok) await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "system.restore.requested", "server");
  return r;
}
