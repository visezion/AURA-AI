import { NextResponse } from "next/server";

/**
 * A redirect to a path on this site with a relative Location header. Behind a reverse proxy, request.url in a
 * route handler is the server's internal address (for example https://0.0.0.0:3000), so an absolute URL built
 * from it sends the browser nowhere. Browsers resolve a relative Location against the address they used.
 */
export function redirectTo(path: string, status: 302 | 303 | 307 = 302, params?: Record<string, string>): NextResponse {
  if (!path.startsWith("/") || path.startsWith("//")) throw new Error("redirectTo needs a path on this site");
  const qs = params ? new URLSearchParams(params).toString() : "";
  return new NextResponse(null, { status, headers: { Location: qs ? `${path}?${qs}` : path, "Cache-Control": "no-store" } });
}
