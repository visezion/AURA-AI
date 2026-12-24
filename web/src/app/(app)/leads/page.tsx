import { and, desc, eq } from "drizzle-orm";
import { Download, Trash2 } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { deleteLead } from "@/app/actions";
import { ConfirmButton } from "@/components/client";
import { Card, Empty, PageHeader, btnDanger, btnSecondary, formatDateTime } from "@/components/ui";
import { getDb } from "@/db";
import { leads, products } from "@/db/schema";
import { requireSession } from "@/server/auth";

export const metadata: Metadata = { title: "Leads" };
export const dynamic = "force-dynamic";

export default async function LeadsPage({ searchParams }: { searchParams: Promise<{ product?: string }> }) {
  const { product } = await searchParams;
  const productId = product && /^\d+$/.test(product) ? Number(product) : null;

  const s = await requireSession();
  const orgId = s.organization.id;
  const db = await getDb();
  const [productList, rows] = await Promise.all([
    db.select({ id: products.id, name: products.name, slug: products.slug }).from(products).where(eq(products.organizationId, orgId)).orderBy(products.name),
    db
      .select({ lead: leads, productName: products.name })
      .from(leads)
      .innerJoin(products, eq(leads.productId, products.id))
      .where(and(eq(leads.organizationId, orgId), productId ? eq(leads.productId, productId) : undefined))
      .orderBy(desc(leads.createdAt)),
  ]);

  const exportHref = productId ? `/leads/export?product=${productId}` : "/leads/export";
  const pill = (active: boolean) =>
    `rounded-full border px-3 py-1 text-sm transition ${
      active
        ? "border-teal-700 bg-teal-700 text-white"
        : "border-stone-300 bg-white text-stone-700 hover:bg-stone-50 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200 dark:hover:bg-stone-800"
    }`;

  return (
    <>
      <PageHeader
        title="Leads"
        subtitle={`${rows.length} ${rows.length === 1 ? "person has" : "people have"} signed up${productId ? " for this product" : ""}.`}
        action={
          rows.length > 0 ? (
            <a href={exportHref} className={btnSecondary} download>
              <Download className="size-4" aria-hidden /> Download CSV
            </a>
          ) : undefined
        }
      />

      {productList.length > 1 && (
        <nav aria-label="Filter by product" className="mb-5 flex flex-wrap gap-2">
          <Link href="/leads" className={pill(!productId)} aria-current={!productId ? "page" : undefined}>
            All products
          </Link>
          {productList.map((p) => (
            <Link
              key={p.id}
              href={`/leads?product=${p.id}`}
              className={pill(productId === p.id)}
              aria-current={productId === p.id ? "page" : undefined}
            >
              {p.name}
            </Link>
          ))}
        </nav>
      )}

      {rows.length === 0 ? (
        <Card>
          <Empty>
            No sign-ups yet. Leads arrive when someone fills in the form on a product&apos;s landing page at /p/&#123;slug&#125;.
          </Empty>
          {productList.length > 0 && (
            <ul className="mt-4 space-y-1 text-sm">
              {productList.map((p) => (
                <li key={p.id}>
                  <Link href={`/p/${p.slug}`} className="font-medium text-teal-700 hover:underline dark:text-teal-400">
                    {p.name}
                  </Link>{" "}
                  <span className="text-stone-500">/p/{p.slug}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-stone-200 bg-white shadow-sm dark:border-stone-800 dark:bg-stone-900">
          <table className="w-full min-w-[40rem] text-left text-sm">
            <thead className="border-b border-stone-200 text-xs uppercase tracking-wide text-stone-500 dark:border-stone-800 dark:text-stone-400">
              <tr>
                <th scope="col" className="px-4 py-3 font-semibold">Name</th>
                <th scope="col" className="px-4 py-3 font-semibold">Email</th>
                <th scope="col" className="px-4 py-3 font-semibold">Product</th>
                <th scope="col" className="px-4 py-3 font-semibold">Consent</th>
                <th scope="col" className="px-4 py-3 font-semibold">Source</th>
                <th scope="col" className="px-4 py-3 font-semibold">Signed up</th>
                <th scope="col" className="px-4 py-3"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-stone-100 dark:divide-stone-800">
              {rows.map(({ lead: l, productName }) => (
                <tr key={l.id}>
                  <td className="px-4 py-3 font-medium">{l.name || "—"}</td>
                  <td className="px-4 py-3">{l.email}</td>
                  <td className="px-4 py-3">{productName}</td>
                  <td className="px-4 py-3">{l.consent ? "Yes" : "No"}</td>
                  <td className="px-4 py-3">{l.source}</td>
                  <td className="whitespace-nowrap px-4 py-3 text-stone-500">{formatDateTime(l.createdAt)}</td>
                  <td className="px-4 py-3 text-right">
                    <form action={deleteLead.bind(null, l.id)}>
                      <ConfirmButton className={btnDanger} message={`Delete ${l.email}?`}>
                        <Trash2 className="size-4" aria-hidden />
                        <span className="sr-only">Delete {l.email}</span>
                      </ConfirmButton>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
