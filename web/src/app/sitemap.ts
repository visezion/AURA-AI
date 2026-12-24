import type { MetadataRoute } from "next";
import { getSystemDb } from "@/db";
import { listSitemapEntries } from "@/server/site/pages";

export const dynamic = "force-dynamic";

/** Every published page of every product. URLs use AURA_PUBLIC_URL (only useful to crawlers when that is a public address). */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const entries = await listSitemapEntries(await getSystemDb());
  return entries.map((e) => ({ url: e.url, lastModified: e.lastModified }));
}
