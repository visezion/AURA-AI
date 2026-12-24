import type { Metadata } from "next";
import { notFound, permanentRedirect } from "next/navigation";
import { getSystemDb } from "@/db";
import { isHomePage, loadProduct, loadPublishedCandidates, loadRelated, pagePath, resolvePageForRequest } from "@/server/site/pages";
import { resolveTheme } from "@/server/site/theme";
import PageView from "../../_components/PageView";
import { pageMetadata, pickAttribution, trackView, type SearchParams } from "../../_components/site";

export const dynamic = "force-dynamic";

type Params = Promise<{ slug: string; page: string }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { slug, page: pageSlug } = await params;
  const db = await getSystemDb();
  const product = await loadProduct(db, slug);
  if (!product) return { title: "Not found" };
  const [control] = await loadPublishedCandidates(db, product.id, pageSlug);
  if (!control) return { title: "Not found", robots: { index: false } };
  return pageMetadata(product, control, pagePath(product, control));
}

export default async function HostedPage({ params, searchParams }: { params: Params; searchParams: Promise<SearchParams> }) {
  const { slug, page: pageSlug } = await params;
  const sp = await searchParams;
  const db = await getSystemDb();
  const product = await loadProduct(db, slug);
  if (!product) notFound();
  const hit = await resolvePageForRequest(db, product.id, pageSlug);
  if (!hit) notFound(); // drafts, review, archived, rejected and unverified pages are never public
  // The product home lives at /p/<slug>, not /p/<slug>/home.
  if (isHomePage(product, hit.page)) permanentRedirect(`/p/${product.slug}`);
  await trackView(db, product, hit.page, sp);
  const related = await loadRelated(db, hit.page, product);
  return <PageView product={product} page={hit.page} theme={resolveTheme(product.brand)} related={related} attribution={pickAttribution(sp)} />;
}
