"use server";

import { redirect } from "next/navigation";
import { getDb } from "@/db";
import { requireSession } from "@/server/auth";
import { rateLimit } from "@/server/rate-limit";
import { collectAudience } from "@/server/social/audience";

/** Reads follower counts now instead of waiting for the hourly job, then shows what happened. Read-only towards the platforms. */
export async function checkFollowersNow(): Promise<void> {
  const { user, organization } = await requireSession("admin");
  const db = await getDb();
  if (!(await rateLimit(db, `audience:${user.id}`, 6, 10 * 60))) redirect("/audience?note=" + encodeURIComponent("Checked too often. Try again in a few minutes."));
  const r = await collectAudience(db, { organizationId: organization.id, force: true });
  const parts = [`Checked ${r.saved} account(s).`, ...r.errors.slice(0, 3)];
  redirect(`/audience?note=${encodeURIComponent(parts.join(" ").slice(0, 600))}&failed=${r.errors.length ? 1 : 0}`);
}
