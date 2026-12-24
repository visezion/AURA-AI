import { desc, eq, sql } from "drizzle-orm";
import { ExternalLink } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { deleteProduct, generateDraft, updateProduct } from "@/app/actions";
import { ConfirmButton, SubmitButton } from "@/components/client";
import { PostCard } from "@/components/PostCard";
import {
  Card,
  CardTitle,
  Empty,
  PageHeader,
  StatusBadge,
  btnDanger,
  btnPrimary,
  btnSecondary,
  formatDate,
  input,
  label,
} from "@/components/ui";
import { getDb } from "@/db";
import { CHANNELS, campaigns, leads, posts, products } from "@/db/schema";
import { ANGLES, ANGLE_LABELS, CHANNEL_LABELS, aiConfigured } from "@/lib/generate";

async function load(raw: string) {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) return null;
  const db = await getDb();
  const [product] = await db.select().from(products).where(eq(products.id, id));
  return product ? { db, product } : null;
}

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  const found = await load(id);
  return { title: found?.product.name ?? "Product" };
}

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const found = await load(id);
  if (!found) notFound();
  const { db, product } = found;

  const [productPosts, productCampaigns, [leadCount]] = await Promise.all([
    db.select().from(posts).where(eq(posts.productId, product.id)).orderBy(desc(posts.createdAt)),
    db.select().from(campaigns).where(eq(campaigns.productId, product.id)).orderBy(desc(campaigns.createdAt)),
    db.select({ n: sql<number>`count(*)::int` }).from(leads).where(eq(leads.productId, product.id)),
  ]);

  const ai = aiConfigured();

  return (
    <>
      <PageHeader
        title={product.name}
        subtitle={product.tagline || undefined}
        action={
          <a href={`/p/${product.slug}`} target="_blank" rel="noopener noreferrer" className={btnSecondary}>
            View landing page <ExternalLink className="size-4" aria-hidden />
          </a>
        }
      />

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <Card>
            <CardTitle>Write drafts</CardTitle>
            <form action={generateDraft} className="grid gap-4 sm:grid-cols-3">
              <input type="hidden" name="productId" value={product.id} />
              <div>
                <label className={label} htmlFor="gen-channel">
                  Where it will go
                </label>
                <select id="gen-channel" name="channel" className={input} defaultValue="linkedin">
                  {CHANNELS.map((c) => (
                    <option key={c} value={c}>
                      {CHANNEL_LABELS[c]}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={label} htmlFor="gen-angle">
                  Angle
                </label>
                <select id="gen-angle" name="angle" className={input}>
                  {ANGLES.map((a) => (
                    <option key={a} value={a}>
                      {ANGLE_LABELS[a]}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={label} htmlFor="gen-campaign">
                  Campaign (optional)
                </label>
                <select id="gen-campaign" name="campaignId" className={input} defaultValue="">
                  <option value="">No campaign</option>
                  {productCampaigns.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex flex-wrap items-center gap-3 sm:col-span-3">
                <SubmitButton className={btnPrimary} pendingText="Writing…">
                  Write draft
                </SubmitButton>
                <p className="text-xs text-stone-500 dark:text-stone-400">
                  {ai
                    ? "Claude will write this draft from the details you saved for this product."
                    : "Claude is not set up, so drafts come from simple templates built from your product details."}
                </p>
              </div>
            </form>
          </Card>

          <section aria-labelledby="posts-heading" className="space-y-4">
            <h2 id="posts-heading" className="text-sm font-semibold uppercase tracking-wide text-stone-500 dark:text-stone-400">
              Posts ({productPosts.length})
            </h2>
            {productPosts.length === 0 ? (
              <Empty>No posts for this product yet. Write your first draft above.</Empty>
            ) : (
              productPosts.map((p) => <PostCard key={p.id} post={p} />)
            )}
          </section>
        </div>

        <div className="space-y-6">
          <Card>
            <CardTitle>Product details</CardTitle>
            <form action={updateProduct.bind(null, product.id)} className="space-y-4">
              <div>
                <label className={label} htmlFor="edit-name">
                  Name
                </label>
                <input id="edit-name" name="name" required maxLength={120} defaultValue={product.name} className={input} />
              </div>
              <div>
                <label className={label} htmlFor="edit-url">
                  Website
                </label>
                <input id="edit-url" name="url" type="url" defaultValue={product.url} placeholder="https://example.com" className={input} />
              </div>
              <div>
                <label className={label} htmlFor="edit-tagline">
                  Tagline
                </label>
                <input id="edit-tagline" name="tagline" maxLength={200} defaultValue={product.tagline} className={input} />
              </div>
              <div>
                <label className={label} htmlFor="edit-description">
                  Description
                </label>
                <textarea id="edit-description" name="description" rows={5} maxLength={2000} defaultValue={product.description} className={input} />
              </div>
              <div>
                <label className={label} htmlFor="edit-audience">
                  Audience
                </label>
                <input id="edit-audience" name="audience" maxLength={500} defaultValue={product.audience} className={input} />
              </div>
              <div>
                <label className={label} htmlFor="edit-tone">
                  Tone
                </label>
                <input id="edit-tone" name="tone" maxLength={120} defaultValue={product.tone} placeholder="professional" className={input} />
              </div>
              <SubmitButton className={btnPrimary} pendingText="Saving…">
                Save changes
              </SubmitButton>
            </form>
          </Card>

          <Card>
            <CardTitle
              action={
                <Link href="/campaigns" className="text-sm text-teal-700 hover:underline dark:text-teal-400">
                  Campaigns
                </Link>
              }
            >
              Campaigns
            </CardTitle>
            {productCampaigns.length === 0 ? (
              <Empty>No campaigns yet.</Empty>
            ) : (
              <ul className="space-y-3">
                {productCampaigns.map((c) => (
                  <li key={c.id}>
                    <Link href="/campaigns" className="-m-2 block rounded-lg p-2 hover:bg-stone-50 dark:hover:bg-stone-800">
                      <p className="flex items-center gap-2 text-sm font-medium">
                        {c.name} <StatusBadge status={c.status} />
                      </p>
                      {(c.startDate || c.endDate) && (
                        <p className="mt-0.5 text-xs text-stone-500">
                          {formatDate(c.startDate)}
                          {c.startDate && c.endDate ? " to " : ""}
                          {formatDate(c.endDate)}
                        </p>
                      )}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card>
            <CardTitle>Leads</CardTitle>
            <p className="text-sm text-stone-700 dark:text-stone-300">
              <span className="text-2xl font-semibold tabular-nums">{leadCount?.n ?? 0}</span> sign-ups from the landing page.{" "}
              <Link href="/leads" className="text-teal-700 hover:underline dark:text-teal-400">
                See leads
              </Link>
            </p>
          </Card>

          <Card className="border-red-200 dark:border-red-900">
            <CardTitle>Danger zone</CardTitle>
            <p className="mb-3 text-sm text-stone-600 dark:text-stone-400">
              Deleting this product also deletes all of its posts, campaigns and leads. This cannot be undone.
            </p>
            <form action={deleteProduct.bind(null, product.id)}>
              <ConfirmButton
                className={btnDanger}
                message={`Delete "${product.name}" and all of its posts, campaigns and leads? This cannot be undone.`}
              >
                Delete this product
              </ConfirmButton>
            </form>
          </Card>
        </div>
      </div>
    </>
  );
}
