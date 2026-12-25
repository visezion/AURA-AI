import { NextResponse } from "next/server";
import { getSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { currentVersion, readUpdateLog, readUpdateStatus } from "@/server/updates";

export const dynamic = "force-dynamic";

/** Live progress for Settings > Updates (owners and admins). Polled while an update runs, including across the restart. */
export async function GET() {
  const session = await getSession();
  if (!session || !hasRole(session.role, "admin")) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const [status, log] = await Promise.all([readUpdateStatus(), readUpdateLog()]);
  return NextResponse.json({ version: currentVersion(), status, log }, { headers: { "Cache-Control": "no-store" } });
}
