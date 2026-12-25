import type { Metadata } from "next";
import { eq } from "drizzle-orm";
import { PageHeader } from "@/components/ui";
import { getDb } from "@/db";
import { AGENTS, products } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { lastBriefAt, loadHistory } from "@/server/assistant/answer";
import { TalkChat, type Msg } from "./chat";

export const metadata: Metadata = { title: "Talk to the CMO" };
export const dynamic = "force-dynamic";

export default async function TalkPage() {
  const { user, organization } = await requireSession();
  const db = await getDb();
  const [list, history, last] = await Promise.all([
    db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, organization.id)).orderBy(products.name),
    loadHistory(db, organization.id, user.id),
    lastBriefAt(db, organization.id, user.id),
  ]);
  const initial: Msg[] = history.map((m) => {
    const meta = m.meta as { mode?: string; note?: string | null; kind?: string };
    return { id: m.id, role: m.role, content: m.content, mode: meta.mode ?? null, note: meta.note ?? null, kind: meta.kind ?? null, at: m.createdAt.toISOString() };
  });
  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader title="Talk to the CMO" subtitle="Speak or type to the head of your AI marketing department. Ask for a brief of everything that happened, or ask about anything the agents did." />
      <TalkChat agents={AGENTS} products={list} initial={initial} lastBrief={last?.toISOString() ?? null} />
    </div>
  );
}
