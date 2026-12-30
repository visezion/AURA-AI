import type { Metadata } from "next";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { ConfirmButton, SubmitButton } from "@/components/client";
import { Card, CardTitle, Empty, PageHeader, btnGhost, btnPrimary, btnSecondary, formatDateTime, input, label } from "@/components/ui";
import { getDb } from "@/db";
import { connectors, socialComments, type SocialRepliesSettings } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import { MAX_REPLIES_PER_DAY, REPLY_KINDS, repliesOn, repliesPerDay } from "@/server/social/replies";
import { HeldReplyForm } from "./HeldReplyForm";
import { checkCommentsNow, dismissComment, saveReplySettings } from "./actions";

export const metadata: Metadata = { title: "Comments" };
export const dynamic = "force-dynamic";

const PLATFORM: Record<string, string> = {
  youtube: "YouTube",
  facebook: "Facebook",
  instagram: "Instagram",
  threads: "Threads",
  bluesky: "Bluesky",
  mastodon: "Mastodon",
  google_business: "Google reviews",
};

/** The extra permission each platform needs for replies (shown so the owner knows what a reconnect must include). */
const NEEDS: Record<string, string> = {
  youtube: "Refresh token with the youtube.force-ssl scope",
  facebook: "Token with pages_read_engagement, pages_read_user_content, pages_manage_engagement",
  instagram: "Token with instagram_business_manage_comments (or instagram_manage_comments via the Page)",
  threads: "Token with threads_read_replies, threads_manage_replies",
  bluesky: "Nothing extra",
  mastodon: "Nothing extra",
  google_business: "Nothing extra",
};

const STATUS_STYLE: Record<string, string> = {
  replied: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
  held: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300",
  skipped: "bg-stone-100 text-stone-600 dark:bg-stone-800 dark:text-stone-300",
  new: "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300",
  failed: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
};
const STATUS_LABEL: Record<string, string> = { replied: "Replied", held: "Waiting for you", skipped: "Left", new: "New", failed: "Failed" };

export default async function CommentsPage() {
  const s = await requireSession("viewer");
  const orgId = s.organization.id;
  const settings = (s.organization.socialReplies ?? {}) as SocialRepliesSettings;
  const canEdit = hasRole(s.role, "admin");
  const canAct = hasRole(s.role, "editor");
  const db = await getDb();
  const accounts = await db
    .select({ id: connectors.id, kind: connectors.kind, label: connectors.accountLabel })
    .from(connectors)
    .where(and(eq(connectors.organizationId, orgId), eq(connectors.status, "operational"), inArray(connectors.kind, [...REPLY_KINDS])))
    .orderBy(connectors.id);
  const since = new Date(Date.now() - 86_400_000);
  const [counts] = await db
    .select({
      replied: sql<number>`count(*) filter (where ${socialComments.status} = 'replied' and ${socialComments.repliedAt} >= ${since})`.mapWith(Number),
      held: sql<number>`count(*) filter (where ${socialComments.status} = 'held')`.mapWith(Number),
      waiting: sql<number>`count(*) filter (where ${socialComments.status} = 'new')`.mapWith(Number),
    })
    .from(socialComments)
    .where(eq(socialComments.organizationId, orgId));
  const held = await db
    .select()
    .from(socialComments)
    .where(and(eq(socialComments.organizationId, orgId), eq(socialComments.status, "held")))
    .orderBy(desc(socialComments.commentedAt))
    .limit(30);
  const recent = await db
    .select()
    .from(socialComments)
    .where(and(eq(socialComments.organizationId, orgId), inArray(socialComments.status, ["replied", "skipped", "failed", "new"]), gte(socialComments.createdAt, new Date(Date.now() - 14 * 86_400_000))))
    .orderBy(desc(socialComments.commentedAt))
    .limit(40);
  const on = repliesOn(settings);

  return (
    <>
      <PageHeader title="Comments" subtitle="Aura reads comments, replies, mentions and reviews on your accounts every hour and answers them. Anything sensitive waits here for you." />
      <div className="space-y-6">
        <Card>
          <CardTitle
            action={
              canAct && on && accounts.length ? (
                <form action={checkCommentsNow}>
                  <ConfirmButton className={btnSecondary} message="Read new comments and reply now, instead of waiting for the hourly run?">
                    Check now
                  </ConfirmButton>
                </form>
              ) : undefined
            }
          >
            Automatic replies
          </CardTitle>
          <form action={saveReplySettings} className="flex flex-wrap items-end gap-4">
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="enabled" defaultChecked={on} disabled={!canEdit} className="size-4 accent-teal-700" />
              Reply to comments automatically
            </label>
            <div>
              <label className={label} htmlFor="perDay">
                Replies a day, per account
              </label>
              <input id="perDay" name="perDay" type="number" min={1} max={MAX_REPLIES_PER_DAY} defaultValue={repliesPerDay(settings)} disabled={!canEdit} className={`${input} w-28`} />
            </div>
            {canEdit && (
              <SubmitButton className={btnPrimary} pendingText="Saving…">
                Save
              </SubmitButton>
            )}
          </form>
          <dl className="mt-4 grid gap-4 text-sm sm:grid-cols-4">
            <div>
              <dt className="text-stone-500">Replied (24 h)</dt>
              <dd className="text-2xl font-semibold">{counts?.replied ?? 0}</dd>
            </div>
            <div>
              <dt className="text-stone-500">Waiting for you</dt>
              <dd className="text-2xl font-semibold">{counts?.held ?? 0}</dd>
            </div>
            <div>
              <dt className="text-stone-500">Not read by the AI yet</dt>
              <dd className="text-2xl font-semibold">{counts?.waiting ?? 0}</dd>
            </div>
            <div>
              <dt className="text-stone-500">Last check</dt>
              <dd>{settings.checkedAt ? formatDateTime(new Date(settings.checkedAt)) : "Not yet"}</dd>
            </div>
          </dl>
          {!!settings.notes?.length && (
            <ul className="mt-3 space-y-1 text-sm text-amber-800 dark:text-amber-300">
              {settings.notes.map((n, i) => (
                <li key={i}>{n}</li>
              ))}
            </ul>
          )}
          <p className="mt-3 text-xs text-stone-500">
            Replies use only your verified product facts and what the post itself says. Aura leaves spam, abuse and trolling alone, holds complaints, refunds, legal, press and anything sensitive for you, and always holds 1- and 2-star reviews.
            Posting follows your social publishing policy: with &ldquo;approval&rdquo; every reply waits here.
          </p>
        </Card>

        <Card>
          <CardTitle>Accounts</CardTitle>
          {accounts.length === 0 ? (
            <Empty>Connect YouTube, Facebook, Instagram, Threads, Bluesky, Mastodon or Google Business Profile in Settings › Connections.</Empty>
          ) : (
            <ul className="divide-y divide-stone-200 text-sm dark:divide-stone-800">
              {accounts.map((a) => (
                <li key={a.id} className="flex flex-wrap gap-x-3 py-2">
                  <span className="font-medium">{PLATFORM[a.kind] ?? a.kind}</span>
                  <span className="text-stone-600 dark:text-stone-300">{a.label}</span>
                  <span className="ml-auto text-xs text-stone-500">Needs: {NEEDS[a.kind]}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card>
          <CardTitle>Waiting for you</CardTitle>
          {held.length === 0 ? (
            <Empty>Nothing is waiting.</Empty>
          ) : (
            <ul className="divide-y divide-stone-200 dark:divide-stone-800">
              {held.map((c) => (
                <li key={c.id} className="py-3 text-sm">
                  <div className="flex flex-wrap items-center gap-2 text-stone-500">
                    <span className="font-medium text-stone-800 dark:text-stone-100">{PLATFORM[c.channel] ?? c.channel}</span>
                    <span>{c.author}</span>
                    {c.rating != null && <span>{"★".repeat(c.rating)}{"☆".repeat(5 - c.rating)}</span>}
                    <span>{formatDateTime(c.commentedAt)}</span>
                    {c.url && (
                      <a href={c.url} target="_blank" rel="noreferrer" className="text-teal-700 underline dark:text-teal-400">
                        Open
                      </a>
                    )}
                  </div>
                  <p className="mt-1 whitespace-pre-line">{c.body || "(no text)"}</p>
                  <p className="mt-1 text-xs text-amber-800 dark:text-amber-300">{c.reason}</p>
                  <HeldReplyForm id={c.id} draft={c.reply} canSend={canAct} />
                  {canAct && (
                    <form action={dismissComment} className="mt-1">
                      <input type="hidden" name="id" value={c.id} />
                      <SubmitButton className={btnGhost}>Leave it</SubmitButton>
                    </form>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card>
          <CardTitle>Latest</CardTitle>
          {recent.length === 0 ? (
            <Empty>No comments yet.</Empty>
          ) : (
            <ul className="divide-y divide-stone-200 dark:divide-stone-800">
              {recent.map((c) => (
                <li key={c.id} className="py-3 text-sm">
                  <div className="flex flex-wrap items-center gap-2 text-stone-500">
                    <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_STYLE[c.status] ?? STATUS_STYLE.new}`}>{STATUS_LABEL[c.status] ?? c.status}</span>
                    <span className="font-medium text-stone-800 dark:text-stone-100">{PLATFORM[c.channel] ?? c.channel}</span>
                    <span>{c.author}</span>
                    <span>{formatDateTime(c.commentedAt)}</span>
                    {(c.replyUrl ?? c.url) && (
                      <a href={c.replyUrl ?? c.url ?? undefined} target="_blank" rel="noreferrer" className="text-teal-700 underline dark:text-teal-400">
                        Open
                      </a>
                    )}
                  </div>
                  <p className="mt-1 whitespace-pre-line">{c.body || "(no text)"}</p>
                  {c.status === "replied" && <p className="mt-1 border-l-2 border-teal-600 pl-2 text-stone-700 dark:text-stone-200">{c.reply}</p>}
                  {c.status !== "replied" && c.reason && <p className="mt-1 text-xs text-stone-500">{c.reason}</p>}
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </>
  );
}
