import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { eq } from "drizzle-orm";
import { ExternalLink } from "lucide-react";
import { getDb } from "@/db";
import { products } from "@/db/schema";
import { headers } from "next/headers";
import { recordDaily } from "@/server/analytics";
import SignupForm from "./SignupForm";

export const dynamic = "force-dynamic";

async function load(slug: string) {
  const db = await getDb();
  const [product] = await db.select().from(products).where(eq(products.slug, slug));
  return product;
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const product = await load(slug);
  if (!product) return { title: "Not found" };
  return { title: product.name, description: product.tagline || undefined };
}

const ATTR_KEYS = ["aura_ref", "utm_source", "utm_medium", "utm_campaign", "utm_content"] as const;

export default async function LandingPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const sp = await searchParams;
  const attribution: Record<string, string> = {};
  for (const k of ATTR_KEYS) {
    const v = Array.isArray(sp[k]) ? sp[k][0] : sp[k];
    if (v) attribution[k] = v.slice(0, 120);
  }
  const product = await load(slug);
  if (!product) notFound();

  // Cookieless first-party count: one daily counter per product, no identifiers stored.
  const purpose = (await headers()).get("purpose") ?? (await headers()).get("sec-purpose") ?? "";
  if (!/prefetch/i.test(purpose)) {
    await recordDaily(await getDb(), product.organizationId, product.id, "landing_views").catch(() => {});
  }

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
