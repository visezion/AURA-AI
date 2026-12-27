import fs from "node:fs/promises";
import path from "node:path";
import { NextResponse } from "next/server";
import { exportFileInfo, migrateDir, readMigrateStatus, uploadInfo } from "@/server/migrate";
import { serverOwnerSession } from "@/server/migrate/access";
import { currentVersion } from "@/server/updates";

export const dynamic = "force-dynamic";

async function hostLog(): Promise<string> {
  try {
    return (await fs.readFile(path.join(migrateDir(), "host.log"), "utf8")).split("\n").slice(-60).join("\n").trim();
  } catch {
    return "";
  }
}

/**
 * Progress for Settings > Backup & move, polled while a backup or restore runs. After a restore replaces the database
 * the old session is gone, so callers without a session get only the operation and its state (no names, no messages)
 * to tell "moved, sign in again" from "rolled back".
 */
export async function GET() {
  const status = await readMigrateStatus();
  const session = await serverOwnerSession();
  if (!session) return NextResponse.json({ signedIn: false, status: { op: status.op, state: status.state } }, { headers: { "Cache-Control": "no-store" } });
  const [exportFile, upload, log] = await Promise.all([exportFileInfo(), uploadInfo(), hostLog()]);
  return NextResponse.json({ signedIn: true, version: currentVersion(), status, exportFile, upload, log }, { headers: { "Cache-Control": "no-store" } });
}
