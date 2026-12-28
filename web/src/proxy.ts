import { NextResponse, type NextRequest } from "next/server";

const PUBLIC_PREFIXES = ["/login", "/setup", "/p/", "/l/", "/u/", "/api/health", "/api/v1/", "/api/unsubscribe/", "/_next/", "/favicon.ico",
  // Phase 8 public surfaces: SEO files, generated media, business unsubscribe, token-protected metrics.
  "/robots.txt", "/sitemap.xml", "/media/", "/b/", "/api/b/", "/api/metrics",
  // Public pages app registrations need (TikTok, Meta, Google, LinkedIn…): home, privacy, terms, data deletion, logo files.
  "/about", "/privacy", "/terms", "/data-deletion", "/brand/"];

/** /api/v1/ authenticates with an API key inside the route, so it must not be redirected to the login page.
 * Fast redirect only. Real session validation happens server-side via requireSession(). */
export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (PUBLIC_PREFIXES.some((p) => pathname === p || pathname.startsWith(p.endsWith("/") ? p : `${p}/`) || pathname === p.replace(/\/$/, ""))) {
    return NextResponse.next();
  }
  if (!request.cookies.get("aura_session")?.value) {
    return NextResponse.redirect(new URL("/login", request.url));
  }
  return NextResponse.next();
}

export const config = {
  // api/teach/upload (books, up to 40 MB) is left out for the same reason and checks the session itself.
  // api/migrate/upload is left out on purpose: the proxy buffers request bodies and cuts them off at 10 MB, and a
  // backup upload is larger. That route checks the session itself.
  matcher: ["/((?!api/migrate/upload|api/teach/upload|_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|css|js|map)$).*)"],
};
