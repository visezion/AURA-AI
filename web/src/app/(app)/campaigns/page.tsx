import { desc, eq, sql } from "drizzle-orm";
import { Trash2 } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { createCampaign, deleteCampaign, setCampaignStatus } from "@/app/actions";
import { ConfirmButton, SubmitButton } from "@/components/client";
import {
  Card,
  CardTitle,
  ChannelBadge,
  Empty,
  PageHeader,
  btnDanger,
  btnGhost,
  btnPrimary,
  formatDate,
  input,
  label,
} from "@/components/ui";
import { getDb } from "@/db";
import { requireSession } from "@/server/auth";
import { CHANNELS, campaigns, posts, products, type Channel, type CampaignStatus } from "@/db/schema";
import { CHANNEL_LABELS } from "@/lib/generate";

export const metadata: Metadata = { title: "Campaigns" };
export const dynamic = "force-dynamic";

const GROUPS: { status: CampaignStatus; title: string; empty: string }[] = [
  { status: "active", title: "Active", empty: "No campaigns running right now." },
  { status: "planned", title: "Planned", empty: "Nothing planned yet." },
  { status: "paused", title: "Paused", empty: "No paused campaigns." },
  { status: "done", title: "Done", empty: "No finished campaigns yet." },
];

const STATUS_LABEL: Record<CampaignStatus, string> = { planned: "Planned", active: "Active", paused: "Paused", done: "Done" };

export default async function CampaignsPage() {
  const s = await requireSession();
  const orgId = s.organization.id;
  const db = await getDb();
  const [productList, rows] = await Promise.all([
    db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, orgId)).orderBy(products.name),
    db
      .select({
        campaign: campaigns,
        productName: products.name,
        postCount: sql<number>`(select count(*) from "posts" where "posts"."campaign_id" = "campaigns"."id")::int`,
      })
      .from(campaigns)
      .innerJoin(products, eq(campaigns.productId, products.id))
      .where(eq(campaigns.organizationId, orgId))
      .orderBy(desc(campaigns.createdAt)),
  ]);

  return (
    <>
      <PageHeader title="Campaigns" subtitle="Group your posts into a push with a goal, channels and dates." />

      <Card className="mb-8">
        <CardTitle>New campaign</CardTitle>
        {productList.length === 0 ? (
          <Empty>
            Add a product first, then you can plan a campaign for it.{" "}
            <Link href="/products" className="font-medium text-teal-700 underline dark:text-teal-400">
              Go to products
            </Link>
          </Empty>
        ) : (
          <form action={createCampaign} className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="c-product" className={label}>
                Product
              </label>
              <select id="c-product" name="productId" required className={input} defaultValue="">
                <option value="" disabled>
                  Choose a product
                </option>
                {productList.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="c-name" className={label}>
                Campaign name
              </label>
              <input id="c-name" name="name" required maxLength={120} className={input} placeholder="Spring launch" />
            </div>
            <div className="sm:col-span-2">
              <label htmlFor="c-goal" className={label}>
                Goal
              </label>
              <input id="c-goal" name="goal" maxLength={300} className={input} placeholder="Get 50 sign-ups before the launch" />
            </div>
            <fieldset className="sm:col-span-2">
              <legend className={label}>Channels</legend>
              <div className="flex flex-wrap gap-x-5 gap-y-2">
                {CHANNELS.map((ch) => (
                  <label key={ch} className="inline-flex items-center gap-2 text-sm text-stone-700 dark:text-stone-300">
                    <input type="checkbox" name="channels" value={ch} className="size-4 accent-teal-700" />
                    {CHANNEL_LABELS[ch]}
                  </label>
                ))}
              </div>
            </fieldset>
            <div>
              <label htmlFor="c-start" className={label}>
                Start date
              </label>
              <input id="c-start" type="date" name="startDate" className={input} />
            </div>
            <div>
              <label htmlFor="c-end" className={label}>
                End date
              </label>
              <input id="c-end" type="date" name="endDate" className={input} />
            </div>
            <div className="sm:col-span-2">
              <SubmitButton className={btnPrimary} pendingText="Creating…">
                Create campaign
              </SubmitButton>
            </div>
          </form>
        )}
      </Card>

      {rows.length === 0 ? (
        <Empty>No campaigns yet. Create your first one above.</Empty>
      ) : (
        <div className="space-y-8">
          {GROUPS.map(({ status, title, empty }) => {
            const items = rows.filter((r) => r.campaign.status === status);
            return (
              <section key={status} aria-labelledby={`group-${status}`}>
                <h2 id={`group-${status}`} className="mb-3 text-sm font-semibold uppercase tracking-wide text-stone-500 dark:text-stone-400">
                  {title} ({items.length})
                </h2>
                {items.length === 0 ? (
                  <Empty>{empty}</Empty>
                ) : (
                  <div className="grid gap-4 lg:grid-cols-2">
                    {items.map(({ campaign: c, productName, postCount }) => (
                      <Card key={c.id}>
                        <h3 className="text-base font-semibold text-stone-900 dark:text-stone-50">{c.name}</h3>
                        <p className="mt-0.5 text-sm text-stone-500 dark:text-stone-400">{productName}</p>
                        {c.goal && <p className="mt-3 text-sm text-stone-700 dark:text-stone-300">{c.goal}</p>}
                        {c.channels.length > 0 && (
                          <div className="mt-3 flex flex-wrap gap-1.5">
                            {c.channels
                              .filter((ch): ch is Channel => (CHANNELS as readonly string[]).includes(ch))
                              .map((ch) => (
                                <ChannelBadge key={ch} channel={ch} />
                              ))}
                          </div>
                        )}
                        <p className="mt-3 text-xs text-stone-500 dark:text-stone-400">
                          {c.startDate || c.endDate
                            ? `${c.startDate ? formatDate(c.startDate) : "No start date"} – ${c.endDate ? formatDate(c.endDate) : "no end date"}`
                            : "No dates set"}
                          {" · "}
                          {postCount} {postCount === 1 ? "post" : "posts"} linked
                        </p>
                        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-stone-100 pt-3 dark:border-stone-800">
                          {(["active", "planned", "done"] as const)
                            .filter((s) => s !== c.status)
                            .map((s) => (
                              <form key={s} action={setCampaignStatus.bind(null, c.id, s)}>
                                <SubmitButton className={btnGhost}>Mark {STATUS_LABEL[s].toLowerCase()}</SubmitButton>
                              </form>
                            ))}
                          <form action={deleteCampaign.bind(null, c.id)} className="ml-auto">
                            <ConfirmButton className={btnDanger} message={`Delete the campaign "${c.name}"? Its posts are kept.`}>
                              <Trash2 className="size-4" aria-hidden />
                              <span className="sr-only">Delete campaign</span>
                            </ConfirmButton>
                          </form>
                        </div>
                      </Card>
                    ))}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}
