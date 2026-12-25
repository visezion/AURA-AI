import type { Metadata } from "next";
import { and, eq, gte, sql } from "drizzle-orm";
import { PageHeader } from "@/components/ui";
import { getDb } from "@/db";
import { AGENTS, decisions, posts, products, workerHeartbeats } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { lastBriefAt, loadHistory } from "@/server/assistant/answer";
import { NEEDS_APPROVAL } from "@/server/autonomy/decisions";
import { audienceSummary } from "@/server/social/audience";
import { TalkChat, type Glance, type Msg } from "./chat";

export const metadata: Metadata = { title: "Talk to the CMO" };
export const dynamic = "force-dynamic";

export default async function TalkPage() {
  const { user, organization } = await requireSession();
  const db = await getDb();
  const o = organization.id;
  const now = new Date();
  const dayAgo = new Date(now.getTime() - 86_400_000);
  const [list, history, last, audience, [published], [scheduled], [waiting], [beat]] = await Promise.all([
    db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, o)).orderBy(products.name),
    loadHistory(db, o, user.id),
    lastBriefAt(db, o, user.id),
    audienceSummary(db, o, now).catch(() => []),
    db.select({ n: sql<number>`count(*)::int` }).from(posts).where(and(eq(posts.organizationId, o), eq(posts.status, "published"), gte(posts.publishedAt, dayAgo))),
    db
      .select({ n: sql<number>`count(*)::int`, next: sql<Date | null>`min(${posts.scheduledAt})` })
      .from(posts)
      .where(and(eq(posts.organizationId, o), eq(posts.status, "scheduled"), gte(posts.scheduledAt, now))),
    db.select({ n: sql<number>`count(*)::int` }).from(decisions).where(and(eq(decisions.organizationId, o), eq(decisions.outcome, NEEDS_APPROVAL))),
    db.select({ at: sql<Date | null>`max(${workerHeartbeats.lastSeenAt})` }).from(workerHeartbeats),
  ]);
  const initial: Msg[] = history.map((m) => {
    const meta = m.meta as { mode?: string; note?: string | null; kind?: string };
    return { id: m.id, role: m.role, content: m.content, mode: meta.mode ?? null, note: meta.note ?? null, kind: meta.kind ?? null, at: m.createdAt.toISOString() };
  });
  const weekly = audience.map((a) => a.change(7));
  const lastBeat = beat?.at ? new Date(beat.at) : null;
  const glance: Glance = {
    followers: audience.length ? audience.reduce((n, a) => n + a.followers, 0) : null,
    followers7d: weekly.some((c) => c !== null) ? weekly.reduce<number>((n, c) => n + (c ?? 0), 0) : null,
    published24h: Number(published?.n ?? 0),
    scheduled: Number(scheduled?.n ?? 0),
    nextPostAt: scheduled?.next ? new Date(scheduled.next).toISOString() : null,
    waiting: Number(waiting?.n ?? 0),
    workerAlive: !!lastBeat && now.getTime() - lastBeat.getTime() < 5 * 60_000,
  };
  return (
    <div className="mx-auto max-w-7xl">
      <PageHeader title="Talk to the CMO" subtitle="Speak or type to the head of your AI marketing department, or ask for a brief of everything that happened." />
      <TalkChat agents={AGENTS} products={list} initial={initial} lastBrief={last?.toISOString() ?? null} glance={glance} />
    </div>
  );
}
