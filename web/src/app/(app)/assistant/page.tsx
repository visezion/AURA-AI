import type { Metadata } from "next";
import { PageHeader } from "@/components/ui";
import { getDb } from "@/db";
import { AGENTS, products } from "@/db/schema";
import { eq } from "drizzle-orm";
import { requireSession } from "@/server/auth";
import { loadHistory } from "@/server/assistant/answer";
import { AssistantChat } from "./chat";

export const metadata: Metadata = { title: "Ask the agents" };
export const dynamic = "force-dynamic";

export default async function AssistantPage() {
  const { user, organization } = await requireSession();
  const db = await getDb();
  const [list, history] = await Promise.all([
    db.select({ id: products.id, name: products.name }).from(products).where(eq(products.organizationId, organization.id)).orderBy(products.name),
    loadHistory(db, organization.id, user.id),
  ]);
  const initial = history.map((m) => ({
    id: m.id,
    role: m.role,
    content: m.content,
    mode: (m.meta as { mode?: string }).mode ?? null,
    note: (m.meta as { note?: string | null }).note ?? null,
    at: m.createdAt.toISOString(),
  }));
  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader title="Ask the agents" subtitle="One place to ask for an update. Answers come only from your own data; this page reports and never changes anything." />
      <AssistantChat agents={AGENTS} products={list} initial={initial} />
    </div>
  );
}
