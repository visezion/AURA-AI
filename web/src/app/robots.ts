import type { MetadataRoute } from "next";
import { PUBLIC_CRAWLABLE } from "@/lib/public-pages";
import { publicBase } from "@/server/agents/util";

export default function robots(): MetadataRoute.Robots {
  // Hosted pages, media and the public About/legal pages are crawlable; the app, API and tracked-link routes are not.
  return {
    rules: [{ userAgent: "*", allow: ["/p/", "/media/", ...PUBLIC_CRAWLABLE], disallow: ["/", "/api/", "/l/", "/u/", "/login", "/setup"] }],
    sitemap: `${publicBase()}/sitemap.xml`,
  };
}
