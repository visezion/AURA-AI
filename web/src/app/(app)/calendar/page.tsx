import { and, asc, eq, sql } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { ChannelBadge, Card, CardTitle, Empty, PageHeader } from "@/components/ui";
import { PostCard } from "@/components/PostCard";
import { getDb } from "@/db";
import { posts, products } from "@/db/schema";
import { requireSession } from "@/server/auth";

export const metadata: Metadata = { title: "Calendar" };
export const dynamic = "force-dynamic";

const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
const timeFmt = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const dayFmt = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short" });

export default async function CalendarPage() {
  const s = await requireSession();
  const orgId = s.organization.id;
  const db = await getDb();
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 14);

  const [scheduled, [draftRow]] = await Promise.all([
    db
      .select({ post: posts, productName: products.name })
      .from(posts)
      .innerJoin(products, eq(posts.productId, products.id))
      .where(and(eq(posts.organizationId, orgId), eq(posts.status, "scheduled")))
      .orderBy(asc(posts.scheduledAt)),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(posts)
      .where(and(eq(posts.organizationId, orgId), eq(posts.status, "draft"))),
  ]);

  const overdue = scheduled.filter((r) => r.post.scheduledAt && r.post.scheduledAt < now);
  const upcoming = scheduled.filter((r) => r.post.scheduledAt && r.post.scheduledAt >= now && r.post.scheduledAt < end);

  const days = Array.from({ length: 14 }, (_, i) => {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    return { date: d, items: upcoming.filter((r) => dayKey(r.post.scheduledAt!) === dayKey(d)) };
  });
  const drafts = draftRow?.n ?? 0;

  return (
    <>
      <PageHeader title="Calendar" subtitle="Your scheduled posts for the next two weeks." />

      {overdue.length > 0 && (
        <section className="mb-8" aria-labelledby="overdue-h">
          <h2 id="overdue-h" className="mb-1 text-sm font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-300">
            Overdue ({overdue.length})
          </h2>
          <p className="mb-3 text-sm text-stone-500 dark:text-stone-400">
            These were due already. Post them, then press “I posted it”, or pick a new time.
          </p>
          <div className="grid gap-4 lg:grid-cols-2">
            {overdue.map(({ post, productName }) => (
              <PostCard key={post.id} post={post} productName={productName} />
            ))}
          </div>
        </section>
      )}

      <ol className="grid gap-3 lg:grid-cols-7">
        {days.map(({ date, items }, i) => (
          <li
            key={i}
            className={`rounded-xl border p-3 shadow-sm ${
              i === 0
                ? "border-teal-300 bg-teal-50/50 dark:border-teal-800 dark:bg-teal-950/30"
                : "border-stone-200 bg-white dark:border-stone-800 dark:bg-stone-900"
            }`}
          >
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-stone-500 dark:text-stone-400">
              {i === 0 ? "Today · " : ""}
              {dayFmt.format(date)}
            </h3>
            {items.length === 0 ? (
              <p className="text-xs text-stone-400">Nothing scheduled</p>
            ) : (
              <ul className="space-y-2">
                {items.map(({ post, productName }) => (
                  <li key={post.id} className="rounded-lg border border-stone-100 p-2 dark:border-stone-800">
                    <div className="flex items-center gap-2">
                      <ChannelBadge channel={post.channel} />
                      <span className="text-xs font-medium tabular-nums text-stone-600 dark:text-stone-300">
                        {timeFmt.format(post.scheduledAt!)}
                      </span>
                    </div>
                    <p className="mt-1 line-clamp-2 text-sm text-stone-800 dark:text-stone-200">{post.body.split("\n")[0]}</p>
                    <p className="mt-0.5 text-xs text-stone-500">{productName}</p>
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ol>

      <Card className="mt-8">
        <CardTitle>Unscheduled drafts</CardTitle>
        {drafts === 0 ? (
          <Empty>No drafts waiting. Everything is scheduled or posted.</Empty>
        ) : (
          <p className="text-sm text-stone-700 dark:text-stone-300">
            You have {drafts} {drafts === 1 ? "draft" : "drafts"} without a time.{" "}
            <Link href="/content?status=draft" className="font-medium text-teal-700 underline dark:text-teal-400">
              Review drafts
            </Link>
          </p>
        )}
      </Card>
    </>
  );
}
