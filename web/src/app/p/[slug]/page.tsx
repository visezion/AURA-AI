import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ExternalLink } from "lucide-react";
import { getSystemDb } from "@/db";
import { recordDaily } from "@/server/analytics";
import { loadProduct, loadRelated, resolveHomeForRequest } from "@/server/site/pages";
import { resolveTheme } from "@/server/site/theme";
import PageView from "../_components/PageView";
import { pageMetadata, pickAttribution, trackView, type SearchParams } from "../_components/site";
import SignupForm from "./SignupForm";

// Rendered per request so each visit is counted and landing-page variants can be chosen (no cookies, no ISR).
export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const db = await getSystemDb();
  const product = await loadProduct(db, slug);
  if (!product) return { title: "Not found" };
  const home = await resolveHomeForRequest(db, product, () => 0); // control copy for metadata
  return pageMetadata(product, home?.page ?? null, `/p/${product.slug}`);
}

export default async function LandingPage({ params, searchParams }: { params: Promise<{ slug: string }>; searchParams: Promise<SearchParams> }) {
  const { slug } = await params;
  const sp = await searchParams;
  const db = await getSystemDb();
  const product = await loadProduct(db, slug);
  if (!product) notFound();
  const attribution = pickAttribution(sp);

  const home = await resolveHomeForRequest(db, product);
  if (home) {
    const counted = await trackView(db, product, home.page, sp);
    if (counted) await recordDaily(db, product.organizationId, product.id, "landing_views").catch(() => {});
    const related = await loadRelated(db, home.page, product);
    return <PageView product={product} page={home.page} theme={resolveTheme(product.brand)} related={related} attribution={attribution} />;
  }

  // No published landing page: the original AURA landing page.
  const counted = await trackView(db, product, null, sp);
  if (counted) await recordDaily(db, product.organizationId, product.id, "landing_views").catch(() => {});

  return (
    <div className="min-h-screen bg-stone-50 text-stone-900">
      <main>
        <section className="bg-gradient-to-b from-teal-50 to-stone-50 px-6 py-20 text-center sm:py-28">
          <div className="mx-auto max-w-3xl">
            <h1 className="text-4xl font-semibold tracking-tight sm:text-6xl">{product.name}</h1>
            {product.tagline && <p className="mt-5 text-lg text-stone-600 sm:text-xl">{product.tagline}</p>}
            {product.url && (
              <a
                href={product.url}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-8 inline-flex items-center gap-2 rounded-lg bg-teal-700 px-5 py-3 text-sm font-medium text-white shadow-sm transition hover:bg-teal-800"
              >
                Visit {product.name}
                <ExternalLink className="h-4 w-4" aria-hidden="true" />
              </a>
            )}
          </div>
        </section>

        {(product.description || product.audience) && (
          <section className="mx-auto grid max-w-4xl gap-10 px-6 py-14 sm:grid-cols-2">
            {product.description && (
              <div>
                <h2 className="text-sm font-semibold uppercase tracking-wide text-stone-500">About</h2>
                <p className="mt-3 whitespace-pre-line leading-relaxed text-stone-700">{product.description}</p>
              </div>
            )}
            {product.audience && (
              <div>
                <h2 className="text-sm font-semibold uppercase tracking-wide text-stone-500">Who it&apos;s for</h2>
                <p className="mt-3 whitespace-pre-line leading-relaxed text-stone-700">{product.audience}</p>
              </div>
            )}
          </section>
        )}

        <section className="px-6 pb-20">
          <div className="mx-auto max-w-md rounded-2xl border border-stone-200 bg-white p-6 shadow-sm">
            <h2 className="text-xl font-semibold">Stay in the loop</h2>
            <p className="mb-5 mt-1 text-sm text-stone-500">Leave your email to hear about {product.name}.</p>
            <SignupForm slug={product.slug} productName={product.name} attribution={attribution} />
          </div>
        </section>
      </main>
      <footer className="border-t border-stone-200 px-6 py-6 text-center text-xs text-stone-500">
        &copy; {new Date().getFullYear()} {product.name}
      </footer>
    </div>
  );
}
