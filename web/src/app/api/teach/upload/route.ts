import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { runAsTenant } from "@/db/tenant";
import { getSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { sameOrigin } from "@/server/migrate/access";
import { rateLimit } from "@/server/rate-limit";
import { sniffKind } from "@/server/teach/extract";
import { createTeachSource, productInOrg } from "@/server/teach/create";
import { TEACH_STOPPED } from "@/server/teach/ingest";
import { DOC_EXTS, MAX_DOC_BYTES, MAX_MEDIA_BYTES, MEDIA_EXTS, extOf } from "@/server/teach/files";

export const dynamic = "force-dynamic";

const fail = (message: string, status: number) => NextResponse.json({ ok: false, message }, { status });

/** Which extensions are acceptable for each file type found from the first bytes. */
const EXTS_FOR: Record<string, readonly string[]> = { pdf: ["pdf"], zip: ["epub", "docx"], text: ["txt", "md"], media: MEDIA_EXTS };

/**
 * Teach Aura upload: a book, document or recording as multipart form data (file, productId?, title?). Server Actions
 * are limited to about 1 MB, so this is a route handler; src/proxy.ts leaves it out because the proxy cuts bodies at
 * 10 MB. It checks the session itself (editor or higher) and the same-origin rule route handlers do not get for free.
 */
export async function POST(request: Request) {
  if (!sameOrigin(request)) return fail("Forbidden", 403);
  const session = await getSession();
  if (!session) return fail("Please sign in again.", 401);
  if (!hasRole(session.role, "editor")) return fail("You need the editor role to teach Aura.", 403);
  // Refuse obviously oversized bodies before reading them (the form adds a little overhead).
  if (Number(request.headers.get("content-length") ?? 0) > MAX_DOC_BYTES + 1024 * 1024) return fail("That file is too large. Documents can be up to 40 MB.", 413);

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail("The upload could not be read. Try again.", 400);
  }
  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0) return fail("Choose a file to upload.", 400);
  const ext = extOf(file.name);
  if (![...DOC_EXTS, ...MEDIA_EXTS].includes(ext as never)) return fail("Aura reads PDF, EPUB, Word (.docx), text and Markdown files, and mp3, m4a, mp4, webm or wav recordings.", 400);
  const isMedia = (MEDIA_EXTS as readonly string[]).includes(ext);
  if (file.size > (isMedia ? MAX_MEDIA_BYTES : MAX_DOC_BYTES)) {
    return fail(isMedia ? "Recordings can be up to 25 MB." : "Documents can be up to 40 MB.", 413);
  }
  const bytes = Buffer.from(await file.arrayBuffer());
  // The first bytes decide what the file is; the name only has to agree with it.
  const kind = sniffKind(bytes, ext);
  if (!kind || !EXTS_FOR[kind]?.includes(ext)) return fail("This file does not look like a real " + ext.toUpperCase() + " file.", 400);

  const productRaw = String(form.get("productId") ?? "");
  const productId = /^\d{1,9}$/.test(productRaw) ? Number(productRaw) : null;
  const title = String(form.get("title") ?? "").trim().slice(0, 200) || file.name.replace(/\.[^.]+$/, "").slice(0, 200);

  if (session.organization.emergencyStop) return fail(TEACH_STOPPED, 409);
  const db = await getDb();
  const orgId = session.organization.id;
  return runAsTenant(orgId, async () => {
    if (!(await rateLimit(db, `teach-upload:${session.user.id}`, 20, 60 * 60))) return fail("Too many uploads. Try again in a little while.", 429);
    if (!(await productInOrg(db, orgId, productId))) return fail("That product was not found.", 400);
    const id = await createTeachSource(db, {
      organizationId: orgId,
      userId: session.user.id,
      type: isMedia ? "video" : "file",
      productId,
      title,
      fileName: file.name,
      file: { ext, bytes },
    }).catch((e: unknown) => {
      console.error("[teach] upload failed:", (e as Error).message);
      return null;
    });
    if (id === null) return fail("The upload could not be saved. Try again.", 500);
    return NextResponse.json({ ok: true, id });
  });
}
