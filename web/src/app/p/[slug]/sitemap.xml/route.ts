import { getSystemDb } from "@/db";
import { escapeHtml } from "@/server/site/markdown";
import { listSitemapEntries } from "@/server/site/pages";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const entries = await listSitemapEntries(await getSystemDb(), slug);
  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    entries.map((e) => `<url><loc>${escapeHtml(e.url)}</loc><lastmod>${e.lastModified.toISOString()}</lastmod></url>`).join("\n") +
    `\n</urlset>\n`;
  return new Response(xml, { headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=300" } });
}
