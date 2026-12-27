import { Readable } from "node:stream";
import { getDb } from "@/db";
import { audit } from "@/server/audit";
import { exportStream, organizationNames, pauseAllOrganizations } from "@/server/migrate";
import { sameOrigin, serverOwnerSession } from "@/server/migrate/access";
import { BundleError, passphraseProblem } from "@/server/migrate/bundle";

export const dynamic = "force-dynamic";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (message: string, status: number) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><title>Backup</title><body style="font-family:system-ui;max-width:40rem;margin:4rem auto;padding:0 1rem"><p>${esc(message)}</p><p><a href="/settings/backup">Back to Backup &amp; move</a></p></body>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );

/**
 * Downloads the encrypted .aura file (a normal form post, so the browser streams it straight to disk). The passphrase
 * encrypts the file and is never stored. Optionally pauses every organization on this server afterwards, so the old
 * and new servers do not both post once the backup is restored elsewhere.
 */
export async function POST(request: Request) {
  if (!sameOrigin(request)) return page("This request did not come from this Aura.", 403);
  const session = await serverOwnerSession();
  if (!session) return page("Only the server owner can download a full backup.", 403);
  const form = await request.formData();
  const passphrase = String(form.get("passphrase") ?? "");
  if (passphrase !== String(form.get("passphrase2") ?? "")) return page("The two passphrases are different. Go back and type them again.", 400);
  const problem = passphraseProblem(passphrase);
  if (problem) return page(problem, 400);
  const db = await getDb();
  try {
    const { stream, filename } = await exportStream(passphrase, await organizationNames(db));
    const pause = form.get("pause") === "on";
    if (pause) await pauseAllOrganizations(db);
    await audit(db, session.organization.id, { type: "user", id: String(session.user.id) }, "system.backup.downloaded", "server", { pausedThisServer: pause });
    return new Response(Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (e) {
    return page(e instanceof BundleError ? e.message : `The backup could not be prepared: ${(e as Error).message}`, 400);
  }
}
