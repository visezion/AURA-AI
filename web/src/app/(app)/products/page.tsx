import { eq, sql } from "drizzle-orm";
import { AUDIENCE_ZONES } from "@/server/timing";
import { ArrowRight, Package } from "lucide-react";
import Link from "next/link";
import { createProduct } from "@/app/actions";
import { SubmitButton } from "@/components/client";
import { Card, CardTitle, Empty, PageHeader, btnPrimary, input, label } from "@/components/ui";
import { getDb } from "@/db";
import { products } from "@/db/schema";
import { requireSession } from "@/server/auth";

export const metadata = { title: "Products" };

export default async function ProductsPage() {
  const s = await requireSession();
  const db = await getDb();
  const rows = await db
    .select({
      product: products,
      campaigns: sql<number>`(select count(*) from "campaigns" where "campaigns"."product_id" = "products"."id")::int`,
      posts: sql<number>`(select count(*) from "posts" where "posts"."product_id" = "products"."id")::int`,
      leads: sql<number>`(select count(*) from "leads" where "leads"."product_id" = "products"."id")::int`,
    })
    .from(products)
    .where(eq(products.organizationId, s.organization.id))
    .orderBy(sql`${products.createdAt} desc`);

  return (
    <>
      <PageHeader title="Products" subtitle="Everything you promote lives here. Add a product, then write posts for it." />

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2">
          {rows.length === 0 ? (
            <Empty>No products yet. Add your first one using the form.</Empty>
          ) : (
            <ul className="grid gap-4 sm:grid-cols-2">
              {rows.map(({ product, campaigns: c, posts: p, leads: l }) => (
                <li key={product.id}>
                  <Link
                    href={`/products/${product.id}`}
                    className="group block h-full rounded-xl border border-stone-200 bg-white p-5 shadow-sm transition hover:border-teal-300 dark:border-stone-800 dark:bg-stone-900"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <Package className="size-5 text-teal-700 dark:text-teal-400" aria-hidden />
                      <ArrowRight className="size-4 text-stone-400 group-hover:text-teal-700" aria-hidden />
                    </div>
                    <h2 className="mt-3 text-base font-semibold">{product.name}</h2>
                    {product.tagline && <p className="mt-1 text-sm text-stone-600 dark:text-stone-300">{product.tagline}</p>}
                    {product.url && <p className="mt-1 truncate text-xs text-teal-700 dark:text-teal-400">{product.url}</p>}
                    <dl className="mt-4 flex gap-4 text-xs text-stone-500 dark:text-stone-400">
                      <div>
                        <dt className="sr-only">Campaigns</dt>
                        <dd>
                          <span className="font-semibold tabular-nums text-stone-800 dark:text-stone-200">{c}</span> {c === 1 ? "campaign" : "campaigns"}
                        </dd>
                      </div>
                      <div>
                        <dt className="sr-only">Posts</dt>
                        <dd>
                          <span className="font-semibold tabular-nums text-stone-800 dark:text-stone-200">{p}</span> {p === 1 ? "post" : "posts"}
                        </dd>
                      </div>
                      <div>
                        <dt className="sr-only">Leads</dt>
                        <dd>
                          <span className="font-semibold tabular-nums text-stone-800 dark:text-stone-200">{l}</span> {l === 1 ? "lead" : "leads"}
                        </dd>
                      </div>
                    </dl>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>

        <Card className="self-start">
          <CardTitle>Add a product</CardTitle>
          <form action={createProduct} className="space-y-4">
            <div>
              <label className={label} htmlFor="new-name">
                Name
              </label>
              <input id="new-name" name="name" required maxLength={120} className={input} />
            </div>
            <div>
              <label className={label} htmlFor="new-url">
                Website
              </label>
              <input id="new-url" name="url" type="url" placeholder="https://example.com" className={input} />
            </div>
            <div>
              <label className={label} htmlFor="new-tagline">
                Tagline
              </label>
              <input id="new-tagline" name="tagline" maxLength={200} className={input} />
            </div>
            <div>
              <label className={label} htmlFor="new-description">
                Description
              </label>
              <textarea id="new-description" name="description" rows={4} maxLength={2000} className={input} />
            </div>
            <div>
              <label className={label} htmlFor="new-audience">
                Audience
              </label>
              <input id="new-audience" name="audience" maxLength={500} className={input} />
            </div>
            <div>
              <label className={label} htmlFor="new-zone">
                Where the audience lives
              </label>
              <select id="new-zone" name="audienceZone" defaultValue="worldwide" className={input}>
                {AUDIENCE_ZONES.map((z) => (
                  <option key={z.key} value={z.key}>{z.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={label} htmlFor="new-tone">
                Tone
              </label>
              <input id="new-tone" name="tone" placeholder="professional" maxLength={120} className={input} />
            </div>
            <SubmitButton className={btnPrimary} pendingText="Adding…">
              Add product
            </SubmitButton>
          </form>
        </Card>
      </div>
    </>
  );
}
