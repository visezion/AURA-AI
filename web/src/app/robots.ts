import type { MetadataRoute } from "next";
import { publicBase } from "@/server/agents/util";

export default function robots(): MetadataRoute.Robots {
  // Only hosted pages are crawlable; the app, API and tracked-link routes are not.
  return {
    rules: [{ userAgent: "*", allow: ["/p/", "/media/"], disallow: ["/", "/api/", "/l/", "/u/", "/login", "/setup"] }],
    sitemap: `${publicBase()}/sitemap.xml`,
  };
}
