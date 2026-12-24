import { asc, desc, eq, gte, sql } from "drizzle-orm";
import { ArrowRight, CalendarClock, Megaphone, PenLine, Users } from "lucide-react";
import Link from "next/link";
import { getDb } from "@/db";
import { campaigns, leads, posts, products } from "@/db/schema";
import { Card, CardTitle, ChannelBadge, Empty, PageHeader, StatusBadge, btnPrimary, formatDateTime } from "@/components/ui";

export default async function HomePage() {
  const db = await getDb();
  const now = new Date();
  const weekAgo = new Date(now.getTime() - 7 * 86_400_000);

  const [[counts], upcoming, recentLeads, activeCampaigns] = await Promise.all([
    db
      .select({
        drafts: sql<number>`count(*) filter (where ${posts.status} = 'draft')::int`,
        scheduled: sql<number>`count(*) filter (where ${posts.status} = 'scheduled')::int`,
        published: sql<number>`count(*) filter (where ${posts.status} = 'published')::int`,
        overdue: sql<number>`count(*) filter (where ${posts.status} = 'scheduled' and ${posts.scheduledAt} < now())::int`,
      })
      .from(posts),
    db
      .select({ post: posts, productName: products.name })
      .from(posts)
      .innerJoin(products, eq(posts.productId, products.id))
      .where(eq(posts.status, "scheduled"))
      .orderBy(asc(posts.scheduledAt))
      .limit(5),
    db
      .select({ lead: leads, productName: products.name })
      .from(leads)
      .innerJoin(products, eq(leads.productId, products.id))
      .where(gte(leads.createdAt, weekAgo))
      .orderBy(desc(leads.createdAt))
      .limit(5),
    db
      .select({ campaign: campaigns, productName: products.name })
      .from(campaigns)
      .innerJoin(products, eq(campaigns.productId, products.id))
      .where(eq(campaigns.status, "active"))
      .orderBy(desc(campaigns.createdAt))
      .limit(4),
  ]);

  const stats = [
    { label: "Drafts to review", value: counts.drafts, icon: PenLine, href: "/content?status=draft" },
    { label: "Scheduled", value: counts.scheduled, icon: CalendarClock, href: "/calendar" },
    { label: "Posted", value: counts.published, icon: Megaphone, href: "/content?status=published" },
    { label: "New leads this week", value: recentLeads.length, icon: Users, href: "/leads" },
  ];

  return (
    <>
      <PageHeader
        title="Good to see you"
        subtitle="Here's what's happening across your marketing."
        action={
          <Link href="/content" className={btnPrimary}>
            <PenLine className="size-4" aria-hidden /> Write a post
          </Link>
        }
      />

      {counts.overdue > 0 && (
        <div className="mb-6 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
          {counts.overdue} scheduled {counts.overdue === 1 ? "post is" : "posts are"} past their time. Post{" "}
          {counts.overdue === 1 ? "it" : "them"} and press “I posted it”, or reschedule.{" "}
          <Link href="/calendar" className="font-medium underline">
            Open calendar
          </Link>
        </div>
      )}

      <div className="mb-8 grid grid-cols-2 gap-4 lg:grid-cols-4">
        {stats.map(({ label, value, icon: Icon, href }) => (
          <Link
            key={label}
            href={href}
            className="group rounded-xl border border-stone-200 bg-white p-5 shadow-sm transition hover:border-teal-300 dark:border-stone-800 dark:bg-stone-900"
          >
            <Icon className="size-5 text-teal-700 dark:text-teal-400" aria-hidden />
            <p className="mt-3 text-3xl font-semibold tabular-nums">{value}</p>
            <p className="mt-1 text-sm text-stone-500 group-hover:text-stone-700 dark:text-stone-400">{label}</p>
          </Link>
        ))}
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardTitle
            action={
              <Link href="/calendar" className="inline-flex items-center gap-1 text-sm text-teal-700 hover:underline dark:text-teal-400">
                Calendar <ArrowRight className="size-3.5" aria-hidden />
              </Link>
            }
          >
            Up next
          </CardTitle>
          {upcoming.length === 0 ? (
            <Empty>Nothing scheduled. Write a post and pick a time.</Empty>
          ) : (
            <ul className="divide-y divide-stone-100 dark:divide-stone-800">
              {upcoming.map(({ post, productName }) => (
                <li key={post.id} className="flex items-start gap-3 py-3">
                  <ChannelBadge channel={post.channel} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm text-stone-800 dark:text-stone-200">{post.body.split("\n")[0]}</p>
                    <p className="mt-0.5 text-xs text-stone-500">
                      {productName} · {formatDateTime(post.scheduledAt)}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card>
          <CardTitle>Active campaigns</CardTitle>
          {activeCampaigns.length === 0 ? (
            <Empty>No active campaigns.</Empty>
          ) : (
            <ul className="space-y-3">
              {activeCampaigns.map(({ campaign, productName }) => (
                <li key={campaign.id}>
                  <Link href="/campaigns" className="block rounded-lg p-2 -m-2 hover:bg-stone-50 dark:hover:bg-stone-800">
                    <p className="text-sm font-medium">{campaign.name}</p>
                    <p className="mt-0.5 flex items-center gap-2 text-xs text-stone-500">
                      {productName} <StatusBadge status={campaign.status} />
                    </p>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card className="lg:col-span-3">
          <CardTitle
            action={
              <Link href="/leads" className="inline-flex items-center gap-1 text-sm text-teal-700 hover:underline dark:text-teal-400">
                All leads <ArrowRight className="size-3.5" aria-hidden />
              </Link>
            }
          >
            New sign-ups this week
          </CardTitle>
          {recentLeads.length === 0 ? (
            <Empty>No sign-ups yet. Share a product’s landing page to start collecting them.</Empty>
          ) : (
            <ul className="divide-y divide-stone-100 dark:divide-stone-800">
              {recentLeads.map(({ lead, productName }) => (
                <li key={lead.id} className="flex justify-between gap-3 py-2.5 text-sm">
                  <span className="font-medium">{lead.name || lead.email}</span>
                  <span className="text-stone-500">
                    {productName} · {formatDateTime(lead.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </>
  );
}
