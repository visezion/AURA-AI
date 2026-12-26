import { and, desc, eq, sql } from "drizzle-orm";
import { AUDIENCE_ZONES } from "@/server/timing";
import { ExternalLink } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import {
  createObjective,
  deleteObjective,
  deleteProduct,
  generateDraft,
  setObjectiveStatus,
  setProductAutonomy,
  updateProduct,
} from "@/app/actions";
import { ConfirmButton, SubmitButton } from "@/components/client";
import { PostCard } from "@/components/PostCard";
import {
  Card,
  CardTitle,
  Empty,
  PageHeader,
  StatusBadge,
  btnDanger,
  btnGhost,
  btnPrimary,
  btnSecondary,
  formatDate,
  input,
  label,
} from "@/components/ui";
import { getDb } from "@/db";
import { loadPostMediaViews } from "@/server/creative/post-media-view";
import { CHANNELS, OBJECTIVE_METRICS, campaigns, leads, objectives, posts, products } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { setAppendUtm } from "./utm-actions";
import { hasRole } from "@/server/auth-core";
import { ANGLES, ANGLE_LABELS, CHANNEL_LABELS } from "@/lib/generate";

async function load(raw: string, orgId: number) {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) return null;
  const db = await getDb();
  const [product] = await db.select().from(products).where(and(eq(products.id, id), eq(products.organizationId, orgId)));
  return product ? { db, product } : null;
}

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const s = await requireSession();
  const { id } = await params;
  const found = await load(id, s.organization.id);
  return { title: found?.product.name ?? "Product" };
}

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const s = await requireSession();
  const orgId = s.organization.id;
  const { id } = await params;
  const found = await load(id, orgId);
  if (!found) notFound();
  const { db, product } = found;

  const [productPosts, productCampaigns, [leadCount], productObjectives] = await Promise.all([
    db.select().from(posts).where(and(eq(posts.productId, product.id), eq(posts.organizationId, orgId))).orderBy(desc(posts.createdAt)),
    db.select().from(campaigns).where(and(eq(campaigns.productId, product.id), eq(campaigns.organizationId, orgId))).orderBy(desc(campaigns.createdAt)),
    db.select({ n: sql<number>`count(*)::int` }).from(leads).where(and(eq(leads.productId, product.id), eq(leads.organizationId, orgId))),
    db.select().from(objectives).where(and(eq(objectives.productId, product.id), eq(objectives.organizationId, orgId))).orderBy(desc(objectives.createdAt)),
  ]);
  const isAdmin = hasRole(s.role, "admin");
  const mv = await loadPostMediaViews(db, orgId, productPosts);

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
                  Drafts use only the details saved for this product. If no AI model is set up in Settings, a simple template writes them.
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
              productPosts.map((p) => <PostCard key={p.id} post={p} media={mv.attached.get(p.id)} choices={mv.choices} />)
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
                <label className={label} htmlFor="edit-zone">
                  Where the audience lives
                </label>
                <select id="edit-zone" name="audienceZone" defaultValue={product.audienceZone} className={input}>
                  {AUDIENCE_ZONES.map((z) => (
                    <option key={z.key} value={z.key}>{z.label}</option>
                  ))}
                </select>
                <p className="mt-1 text-xs text-stone-500">Posts go out at each platform&apos;s peak local hours in this time zone (LinkedIn on working days only), and emails in local business hours. Once an account has enough measured posts, its own best hour wins.</p>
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
            <CardTitle>Autonomous marketing</CardTitle>
            <form action={setProductAutonomy.bind(null, product.id)} className="space-y-3">
              <label className="flex items-start gap-2 text-sm text-stone-700 dark:text-stone-300">
                <input type="checkbox" name="autonomous" defaultChecked={product.autonomous} disabled={!isAdmin} className="mt-0.5 size-4 accent-teal-700" />
                <span>
                  Let Aura run marketing cycles for this product
                  <span className="block text-xs text-stone-500 dark:text-stone-400">
                    Research, plan, write and prepare posts. What leaves the system still depends on the organization mode and approvals.
                  </span>
                </span>
              </label>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={label} htmlFor="cycle-days">
                    Cycle every (days)
                  </label>
                  <input id="cycle-days" name="cycleDays" type="number" min={1} max={90} defaultValue={product.cycleDays} disabled={!isAdmin} className={input} />
                </div>
                <div>
                  <label className={label} htmlFor="posts-cycle">
                    Posts per cycle
                  </label>
                  <input id="posts-cycle" name="postsPerCycle" type="number" min={1} max={30} defaultValue={product.postsPerCycle} disabled={!isAdmin} className={input} />
                </div>
              </div>
              {isAdmin ? (
                <SubmitButton className={btnPrimary} pendingText="Saving…">
                  Save
                </SubmitButton>
              ) : (
                <p className="text-xs text-stone-500">Only admins can change this.</p>
              )}
            </form>
          </Card>

          <Card>
            <CardTitle>Link tracking</CardTitle>
            <form action={setAppendUtm.bind(null, product.id)} className="space-y-3">
              <label className="flex items-start gap-2 text-sm text-stone-700 dark:text-stone-300">
                <input type="checkbox" name="appendUtm" defaultChecked={product.appendUtm} disabled={!isAdmin} className="mt-0.5 size-4 accent-teal-700" />
                <span>
                  Add UTM parameters and aura_ref to tracked links
                  <span className="block text-xs text-stone-500 dark:text-stone-400">
                    Adds missing utm_source, utm_medium, utm_campaign, utm_content and aura_ref when a tracked link redirects. Existing parameters are never changed.
                  </span>
                </span>
              </label>
              {isAdmin ? (
                <SubmitButton className={btnPrimary} pendingText="Saving…">
                  Save
                </SubmitButton>
              ) : (
                <p className="text-xs text-stone-500">Only admins can change this.</p>
              )}
            </form>
          </Card>

          <Card>
            <CardTitle>Objectives</CardTitle>
            {productObjectives.length === 0 ? (
              <Empty>No objectives yet. Add one so agents know what success looks like.</Empty>
            ) : (
              <ul className="mb-4 space-y-3">
                {productObjectives.map((o) => (
                  <li key={o.id} className="rounded-lg border border-stone-100 p-3 dark:border-stone-800">
                    <p className="flex items-center gap-2 text-sm font-medium">
                      {o.title} <StatusBadge status={o.status} />
                    </p>
                    <p className="mt-0.5 text-xs text-stone-500 dark:text-stone-400">
                      {o.target} {o.metric.replace(/_/g, " ")} in {o.periodDays} days
                    </p>
                    <div className="mt-2 flex gap-1">
                      {o.status !== "done" && (
                        <form action={setObjectiveStatus.bind(null, o.id, o.status === "paused" ? "active" : "paused")}>
                          <SubmitButton className={btnGhost}>{o.status === "paused" ? "Resume" : "Pause"}</SubmitButton>
                        </form>
                      )}
                      <form action={deleteObjective.bind(null, o.id)}>
                        <ConfirmButton className={btnDanger} message={`Delete the objective "${o.title}"?`}>
                          Delete
                        </ConfirmButton>
                      </form>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            <form action={createObjective.bind(null, product.id)} className="space-y-3">
              <div>
                <label className={label} htmlFor="obj-title">
                  Title
                </label>
                <input id="obj-title" name="title" required maxLength={160} placeholder="Grow the waiting list" className={input} />
              </div>
              <div>
                <label className={label} htmlFor="obj-metric">
                  Metric
                </label>
                <select id="obj-metric" name="metric" className={input} defaultValue="leads">
                  {OBJECTIVE_METRICS.map((m) => (
                    <option key={m} value={m}>
                      {m.replace(/_/g, " ")}
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={label} htmlFor="obj-target">
                    Target
                  </label>
                  <input id="obj-target" name="target" type="number" min={1} required defaultValue={50} className={input} />
                </div>
                <div>
                  <label className={label} htmlFor="obj-period">
                    Period (days)
                  </label>
                  <input id="obj-period" name="periodDays" type="number" min={1} max={365} required defaultValue={30} className={input} />
                </div>
              </div>
              <SubmitButton className={btnSecondary} pendingText="Adding…">
                Add objective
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
