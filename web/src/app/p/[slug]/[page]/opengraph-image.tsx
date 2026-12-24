import { ImageResponse } from "next/og";
import { getSystemDb } from "@/db";
import { loadProduct, loadPublishedCandidates } from "@/server/site/pages";
import { resolveTheme } from "@/server/site/theme";

export const size = { width: 1200, height: 630 };
export const contentType = "image/png";
export const dynamic = "force-dynamic";

// Simple branded card built from published page data only (title + product name).
export default async function Image({ params }: { params: Promise<{ slug: string; page: string }> }) {
  const { slug, page: pageSlug } = await params;
  const db = await getSystemDb();
  const product = await loadProduct(db, slug);
  const [page] = product ? await loadPublishedCandidates(db, product.id, pageSlug) : [];
  const theme = resolveTheme(product?.brand);
  const title = (page?.title ?? product?.name ?? "Not found").slice(0, 120);
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", justifyContent: "space-between", padding: 72, background: theme.background, color: theme.text }}>
        <div style={{ display: "flex", fontSize: 34, fontWeight: 600, color: theme.link }}>{product?.name ?? ""}</div>
        <div style={{ display: "flex", fontSize: title.length > 70 ? 56 : 72, fontWeight: 700, lineHeight: 1.1 }}>{title}</div>
        <div style={{ display: "flex", width: 160, height: 12, background: theme.primary, borderRadius: 6 }} />
      </div>
    ),
    size,
  );
}
