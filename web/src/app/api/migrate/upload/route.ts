import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { audit } from "@/server/audit";
import { saveUpload } from "@/server/migrate";
import { sameOrigin, serverOwnerSession } from "@/server/migrate/access";

export const dynamic = "force-dynamic";

/**
 * Receives a .aura backup as the raw request body (PUT, streamed to disk, any size). Excluded from src/proxy.ts on
 * purpose: the proxy buffers request bodies and cuts them off at 10 MB. Checking the file starts separately, from
 * Settings > Backup & move, with the passphrase.
 */
export async function PUT(request: Request) {
  if (!sameOrigin(request)) return NextResponse.json({ ok: false, message: "Forbidden" }, { status: 403 });
  const session = await serverOwnerSession();
  if (!session) return NextResponse.json({ ok: false, message: "Only the server owner can restore a backup." }, { status: 403 });
  if (!request.body) return NextResponse.json({ ok: false, message: "No file was sent." }, { status: 400 });
  const r = await saveUpload(request.body as unknown as AsyncIterable<Uint8Array>);
  if (r.ok) {
    await audit(await getDb(), session.organization.id, { type: "user", id: String(session.user.id) }, "system.backup.uploaded", "server", { bytes: r.size });
  }
  return NextResponse.json(r, { status: r.ok ? 200 : 400 });
}
