"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb } from "@/db";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";
import { rateLimit } from "@/server/rate-limit";
import { currentVersion, latestRelease, requestUpdate, type RequestResult } from "@/server/updates";

export async function checkForUpdates(): Promise<void> {
  const { user } = await requireSession("admin");
  const db = await getDb();
  if (await rateLimit(db, `update-check:${user.id}`, 10, 10 * 60)) await latestRelease({ force: true });
  revalidatePath("/settings/updates");
}

/** Owner or admin: asks the server's updater to install the newest release (backup, rebuild, health check, rollback on failure). */
export async function installUpdate(raw: unknown): Promise<RequestResult> {
  const s = await requireSession("admin");
  const tag = z.string().regex(/^v\d+(\.\d+){1,3}$/).safeParse(raw);
  if (!tag.success) return { ok: false, message: "That is not a release tag." };
  const db = await getDb();
  if (!(await rateLimit(db, `update-install:${s.user.id}`, 5, 10 * 60))) return { ok: false, message: "Too many attempts. Wait a few minutes." };
  const r = await requestUpdate(tag.data, s.user.email);
  if (r.ok) await audit(db, s.organization.id, { type: "user", id: String(s.user.id) }, "system.update.requested", tag.data, { from: currentVersion(), to: tag.data });
  return r;
}
