import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { Check, X } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { approveAction, rejectAction } from "@/app/(app)/control/actions";
import { SubmitButton } from "@/components/client";
import { ChannelTag, Pill, StatePill, prettyJson, timeAgo } from "@/components/cc";
import { Card, CardTitle, Empty, PageHeader, btnDanger, btnPrimary } from "@/components/ui";
import { getDb } from "@/db";
import { actions, posts, products } from "@/db/schema";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";

export const metadata: Metadata = { title: "Approvals" };
export const dynamic = "force-dynamic";

type Payload = Record<string, unknown>;
const text = (v: unknown): string => (typeof v === "string" ? v : "");

function Preview({ type, payload, postBodies }: { type: string; payload: Payload; postBodies: Map<number, { body: string; channel: string }> }) {
  const postId = typeof payload.postId === "number" ? payload.postId : null;
  const linked = postId ? postBodies.get(postId) : undefined;
  if (type === "publish_post") {
    const body = text(payload.body) || text(payload.text) || text(payload.content) || linked?.body || "";
    const channel = text(payload.channel) || linked?.channel || "";
    return (
      <div className="rounded-lg bg-stone-50 p-3 text-sm dark:bg-stone-950">
        <p className="mb-1 text-xs text-stone-500">Will be posted to {channel ? <ChannelTag channel={channel} /> : "a channel"}</p>
        <p className="whitespace-pre-wrap">{body || "(no post text recorded)"}</p>
        {payload.simulate === true && <p className="mt-2 text-xs text-violet-700 dark:text-violet-300">This will be simulated, not sent.</p>}
      </div>
    );
  }
  if (type === "send_email") {
    return (
      <div className="rounded-lg bg-stone-50 p-3 text-sm dark:bg-stone-950">
        {text(payload.to) && <p className="text-xs text-stone-500">To: {text(payload.to)}</p>}
        <p className="font-medium">Subject: {text(payload.subject) || "(none)"}</p>
        <p className="mt-1 whitespace-pre-wrap">{text(payload.body) || "(no body recorded)"}</p>
      </div>
    );
  }
  return <pre className="max-h-48 overflow-auto rounded-lg bg-stone-50 p-3 text-xs dark:bg-stone-950">{prettyJson(payload, 2000)}</pre>;
}

export default async function ApprovalsPage() {
  const { organization: org, role } = await requireSession();
  const canDecide = hasRole(role, "editor");
  const db = await getDb();
  const o = org.id;

  const [pending, recent] = await Promise.all([
    db
      .select({ action: actions, productName: products.name })
      .from(actions)
      .leftJoin(products, eq(products.id, actions.productId))
      .where(and(eq(actions.organizationId, o), eq(actions.status, "needs_approval")))
      .orderBy(desc(actions.createdAt)),
    db
      .select({ action: actions, productName: products.name })
      .from(actions)
      .leftJoin(products, eq(products.id, actions.productId))
      .where(and(eq(actions.organizationId, o), ne(actions.status, "needs_approval")))
      .orderBy(desc(actions.createdAt))
      .limit(50),
  ]);

  const ids = pending
    .map((r) => r.action.payload.postId)
    .filter((v): v is number => typeof v === "number");
  const postRows = ids.length
    ? await db.select({ id: posts.id, body: posts.body, channel: posts.channel }).from(posts).where(and(eq(posts.organizationId, o), inArray(posts.id, ids)))
    : [];
  const postBodies = new Map(postRows.map((p) => [p.id, { body: p.body, channel: p.channel }]));

  return (
    <>
      <PageHeader title="Approvals" subtitle="Things Aura wants to do that need a person to say yes. Nothing here has happened yet." />

      <Card>
        <CardTitle action={pending.length ? <Pill tone="amber">{pending.length} waiting</Pill> : undefined}>Waiting for you</CardTitle>
        {pending.length === 0 ? (
          <Empty>Nothing needs approval.</Empty>
        ) : (
          <ul className="space-y-5">
            {pending.map(({ action, productName }) => (
              <li key={action.id} className="rounded-lg border border-stone-200 p-4 dark:border-stone-800">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="font-medium text-stone-900 dark:text-stone-50">{action.title}</h3>
                  <Pill>{action.type}</Pill>
                  {productName && <span className="text-xs text-stone-500">{productName}</span>}
                  <span className="ml-auto text-xs text-stone-500">{timeAgo(action.createdAt)}</span>
                </div>
                <div className="mt-3">
                  <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-stone-500">Why it needs approval</p>
                  {action.reasons.length ? (
                    <ul className="list-disc pl-5 text-sm">
                      {action.reasons.map((r, i) => (
                        <li key={i}>{r}</li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-sm text-stone-500">No reason recorded.</p>
                  )}
                </div>
                <div className="mt-3">
                  <Preview type={action.type} payload={action.payload} postBodies={postBodies} />
                </div>
                {canDecide ? (
                  <div className="mt-3 flex gap-2">
                    <form action={approveAction.bind(null, action.id)}>
                      <SubmitButton className={btnPrimary} pendingText="Approving…"><Check className="size-4" aria-hidden /> Approve</SubmitButton>
                    </form>
                    <form action={rejectAction.bind(null, action.id)}>
                      <SubmitButton className={btnDanger} pendingText="Rejecting…"><X className="size-4" aria-hidden /> Reject</SubmitButton>
                    </form>
                  </div>
                ) : (
                  <p className="mt-3 text-xs text-stone-500">Editors and above can approve or reject.</p>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card className="mt-6">
        <CardTitle>Recent decisions and outcomes</CardTitle>
        {recent.length === 0 ? (
          <Empty>No actions have been decided yet.</Empty>
        ) : (
          <ul className="divide-y divide-stone-100 dark:divide-stone-800">
            {recent.map(({ action, productName }) => (
              <li key={action.id} className="py-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{action.title}</span>
                  <StatePill status={action.status} />
                  <Pill>{action.type}</Pill>
                  {productName && <span className="text-xs text-stone-500">{productName}</span>}
                  <span className="ml-auto text-xs text-stone-500">{timeAgo(action.decidedAt ?? action.createdAt)}</span>
                </div>
                <p className="mt-1 text-stone-600 dark:text-stone-400">
                  Policy said <strong>{action.decision.replace("_", " ")}</strong>
                  {action.reasons.length > 0 ? `: ${action.reasons.join("; ")}` : "."}
                </p>
                {action.error && <p className="mt-1 text-red-700 dark:text-red-400">Error: {action.error}</p>}
                {action.agentRunId && (
                  <Link href={`/agents/runs/${action.agentRunId}`} className="text-xs text-teal-700 underline dark:text-teal-400">See the agent run</Link>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}
