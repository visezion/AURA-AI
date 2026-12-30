import type { MetadataRoute } from "next";
import { PUBLIC_CRAWLABLE } from "@/lib/public-pages";
import { publicBase } from "@/server/agents/util";

// Built per request: AURA_PUBLIC_URL is set when the server starts, not when the image is built, so a prerendered
// robots.txt would point crawlers at http://localhost:3000/sitemap.xml.
export const dynamic = "force-dynamic";

export default function robots(): MetadataRoute.Robots {
  // Hosted pages, media and the public About/legal pages are crawlable; the app, API and tracked-link routes are not.
  return {
    rules: [{ userAgent: "*", allow: ["/p/", "/media/", ...PUBLIC_CRAWLABLE], disallow: ["/", "/api/", "/l/", "/u/", "/login", "/setup"] }],
    sitemap: `${publicBase()}/sitemap.xml`,
  };
}
