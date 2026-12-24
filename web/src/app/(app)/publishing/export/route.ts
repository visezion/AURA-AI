import { and, eq } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/db";
import { pages } from "@/db/schema";
import { getSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { makeTar } from "@/server/publishing/export";
import { pageHtmlDocument } from "@/server/publishing/text";

export const dynamic = "force-dynamic";

/**
 * Static export (no network, no dependency). `?page=<id>` returns one self-contained HTML file;
 * `?product=<id>` returns a .tar with one HTML file per published page whose target is "static".
 */
export async function GET(request: NextRequest) {
  const session = await getSession();
  if (!session || !hasRole(session.role, "admin")) return new NextResponse("Sign in as an admin.", { status: 401 });
  const db = await getDb();
  const q = request.nextUrl.searchParams;
  const orgId = session.organization.id;
  const pageId = Number(q.get("page"));
  if (Number.isInteger(pageId) && pageId > 0) {
    const [p] = await db.select().from(pages).where(and(eq(pages.id, pageId), eq(pages.organizationId, orgId)));
    if (!p || !p.verification?.passed || !["review", "approved", "published"].includes(p.status)) return new NextResponse("Page not found or not verified.", { status: 404 });
    return new NextResponse(pageHtmlDocument(p), {
      headers: { "Content-Type": "text/html; charset=utf-8", "Content-Disposition": `attachment; filename="${p.slug}.html"`, "X-Content-Type-Options": "nosniff" },
    });
  }
  const productId = Number(q.get("product"));
  if (!Number.isInteger(productId) || productId <= 0) return new NextResponse("Give ?page=<id> or ?product=<id>.", { status: 400 });
  const rows = await db
    .select()
    .from(pages)
    .where(and(eq(pages.organizationId, orgId), eq(pages.productId, productId), eq(pages.status, "published"), eq(pages.target, "static")));
  if (rows.length === 0) return new NextResponse("No pages are published to the static export yet.", { status: 404 });
  const index = `<!doctype html><meta charset="utf-8"><title>Pages</title><ul>${rows.map((p) => `<li><a href="${p.slug}.html">${p.title.replace(/[<>&"]/g, "")}</a></li>`).join("")}</ul>\n`;
  const tar = makeTar([{ name: "index.html", content: index }, ...rows.map((p) => ({ name: `${p.slug}.html`, content: pageHtmlDocument(p) }))]);
  return new NextResponse(new Uint8Array(tar), { headers: { "Content-Type": "application/x-tar", "Content-Disposition": `attachment; filename="aura-pages-${productId}.tar"`, "X-Content-Type-Options": "nosniff" } });
}
