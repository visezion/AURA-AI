import { and, desc, eq, inArray } from "drizzle-orm";
import Link from "next/link";
import { createManualPost, generateDraft } from "@/app/actions";
import { SubmitButton } from "@/components/client";
import { loadPostMediaViews } from "@/server/creative/post-media-view";
import { PostCard } from "@/components/PostCard";
import { Card, CardTitle, Empty, PageHeader, btnPrimary, btnSecondary, input, label } from "@/components/ui";
import { getDb } from "@/db";
import { requireSession } from "@/server/auth";
import { CHANNELS, POST_STATUSES, playbookItems, posts, products, type PostStatus } from "@/db/schema";
import { ANGLES, ANGLE_LABELS, CHANNEL_LABELS } from "@/lib/generate";

export const metadata = { title: "Content" };

const FILTERS: { value: PostStatus | "all"; label: string }[] = [
  { value: "all", label: "All" },
  { value: "draft", label: "Drafts" },
  { value: "scheduled", label: "Scheduled" },
  { value: "published", label: "Posted" },
];

export default async function ContentPage({ searchParams }: { searchParams: Promise<{ status?: string }> }) {
  const { status: rawStatus } = await searchParams;
  const status = (POST_STATUSES as readonly string[]).includes(rawStatus ?? "") ? (rawStatus as PostStatus) : undefined;

  const s = await requireSession();
  const orgId = s.organization.id;
  const db = await getDb();
  const [allProducts, rows] = await Promise.all([
    db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, orgId)).orderBy(products.name),
    db
      .select({ post: posts, productName: products.name })
      .from(posts)
      .innerJoin(products, eq(posts.productId, products.id))
      .where(and(eq(posts.organizationId, orgId), status ? eq(posts.status, status) : undefined))
      .orderBy(desc(posts.createdAt))
      .limit(200),
  ]);

  const postIds = rows.map((r) => r.post.id);
  const [mv, marks] = await Promise.all([
    loadPostMediaViews(db, orgId, rows.map((r) => r.post)),
    postIds.length
      ? db
          .select({ postId: playbookItems.postId, kind: playbookItems.kind })
          .from(playbookItems)
          .where(and(eq(playbookItems.organizationId, orgId), inArray(playbookItems.postId, postIds), inArray(playbookItems.kind, ["like", "dislike"])))
      : Promise.resolve([]),
  ]);
  const exampleOf = new Map(marks.map((m) => [m.postId, m.kind as "like" | "dislike"]));

  return (
    <>
      <PageHeader title="Content" subtitle="Write, edit and schedule posts for every channel." />

      {allProducts.length === 0 ? (
        <Empty>
          Add a product first, so drafts know what to talk about.{" "}
          <Link href="/products" className="font-medium text-teal-700 underline">
            Add a product
          </Link>
        </Empty>
      ) : (
        <div className="mb-8 grid gap-6 lg:grid-cols-2">
          <Card>
            <CardTitle>Write a draft for me</CardTitle>
            <form action={generateDraft} className="grid gap-3 sm:grid-cols-3">
              <div>
                <label htmlFor="g-product" className={label}>
                  Product
                </label>
                <select id="g-product" name="productId" className={input} required>
                  {allProducts.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="g-channel" className={label}>
                  Channel
                </label>
                <select id="g-channel" name="channel" className={input}>
                  {CHANNELS.map((c) => (
                    <option key={c} value={c}>
                      {CHANNEL_LABELS[c]}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="g-angle" className={label}>
                  Angle
                </label>
                <select id="g-angle" name="angle" className={input}>
                  {ANGLES.map((a) => (
                    <option key={a} value={a}>
                      {ANGLE_LABELS[a]}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex items-center justify-between gap-3 sm:col-span-3">
                <p className="text-xs text-stone-500">
                  Written from your product facts only. A template is used if no AI model is set up.
                </p>
                <SubmitButton className={btnPrimary} pendingText="Writing…">
                  Write draft
                </SubmitButton>
              </div>
            </form>
          </Card>

          <Card>
            <CardTitle>Write it yourself</CardTitle>
            <form action={createManualPost} className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="m-product" className={label}>
                    Product
                  </label>
                  <select id="m-product" name="productId" className={input} required>
                    {allProducts.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="m-channel" className={label}>
                    Channel
                  </label>
                  <select id="m-channel" name="channel" className={input}>
                    {CHANNELS.map((c) => (
                      <option key={c} value={c}>
                        {CHANNEL_LABELS[c]}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div>
                <label htmlFor="m-body" className={label}>
                  Text
                </label>
                <textarea id="m-body" name="body" rows={3} className={input} required placeholder="What do you want to say?" />
              </div>
              <div className="flex justify-end">
                <SubmitButton className={btnSecondary} pendingText="Saving…">
                  Save draft
                </SubmitButton>
              </div>
            </form>
          </Card>
        </div>
      )}

      <nav aria-label="Filter posts" className="mb-4 flex flex-wrap gap-2">
        {FILTERS.map((f) => {
          const active = (f.value === "all" && !status) || f.value === status;
          return (
            <Link
              key={f.value}
              href={f.value === "all" ? "/content" : `/content?status=${f.value}`}
              aria-current={active ? "page" : undefined}
              className={`rounded-full px-3 py-1 text-sm font-medium transition ${
                active
                  ? "bg-stone-900 text-white dark:bg-stone-100 dark:text-stone-900"
                  : "bg-white text-stone-600 ring-1 ring-stone-200 hover:bg-stone-100 dark:bg-stone-900 dark:text-stone-300 dark:ring-stone-700"
              }`}
            >
              {f.label}
            </Link>
          );
        })}
      </nav>

      {rows.length === 0 ? (
        <Empty>No posts here yet.</Empty>
      ) : (
        <div className="grid gap-4 xl:grid-cols-2">
          {rows.map(({ post, productName }) => (
            <PostCard key={post.id} post={post} productName={productName} media={mv.attached.get(post.id)} choices={mv.choices} example={exampleOf.get(post.id) ?? null} />
          ))}
        </div>
      )}
    </>
  );
}
