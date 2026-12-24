"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb } from "@/db";
import {
  AGENTS,
  KNOWLEDGE_KINDS,
  LEAD_STATUSES,
  cycles,
  knowledge,
  leads,
  organizations,
  products,
  prospects,
  type AgentKind,
  type LeadStatus,
} from "@/db/schema";
import { requireSession } from "@/server/auth";
import { audit } from "@/server/audit";
import { decideAction } from "@/server/agents/framework";
import { cancelJob, cancelOrganizationJobs, enqueue, retryDeadJob } from "@/server/jobs/queue";

function refresh() {
  revalidatePath("/", "layout");
}

const who = (userId: number) => ({ type: "user" as const, id: String(userId) });

async function cancelRunningCycles(db: Awaited<ReturnType<typeof getDb>>, organizationId: number) {
  await db
    .update(cycles)
    .set({ status: "cancelled", finishedAt: new Date() })
    .where(and(eq(cycles.organizationId, organizationId), eq(cycles.status, "running")));
}

/* ---------------------------- organisation controls ---------------------------- */

export async function pauseAura(): Promise<void> {
  const { user, organization } = await requireSession("admin");
  const db = await getDb();
  await db.update(organizations).set({ paused: true }).where(eq(organizations.id, organization.id));
  await audit(db, organization.id, who(user.id), "control.pause", `org:${organization.id}`);
  refresh();
}

export async function resumeAura(): Promise<void> {
  const { user, organization } = await requireSession("admin");
  if (organization.emergencyStop) throw new Error("Emergency stop is active. An owner must clear it first.");
  const db = await getDb();
  await db.update(organizations).set({ paused: false }).where(eq(organizations.id, organization.id));
  await audit(db, organization.id, who(user.id), "control.resume", `org:${organization.id}`);
  refresh();
}

export async function stopAura(): Promise<void> {
  const { user, organization } = await requireSession("admin");
  const db = await getDb();
  await db.update(organizations).set({ paused: true }).where(eq(organizations.id, organization.id));
  const cancelled = await cancelOrganizationJobs(db, organization.id);
  await cancelRunningCycles(db, organization.id);
  await audit(db, organization.id, who(user.id), "control.stop", `org:${organization.id}`, { cancelledJobs: cancelled });
  refresh();
}

export async function emergencyStop(): Promise<void> {
  const { user, organization } = await requireSession("editor");
  const db = await getDb();
  await db.update(organizations).set({ emergencyStop: true, paused: true }).where(eq(organizations.id, organization.id));
  const cancelled = await cancelOrganizationJobs(db, organization.id);
  await cancelRunningCycles(db, organization.id);
  await audit(db, organization.id, who(user.id), "control.emergency_stop", `org:${organization.id}`, { cancelledJobs: cancelled });
  refresh();
}

export async function clearEmergency(formData: FormData): Promise<void> {
  const { user, organization } = await requireSession("owner");
  if (String(formData.get("confirm") ?? "").trim() !== "RESUME") throw new Error('Type RESUME to clear the emergency stop.');
  const db = await getDb();
  await db.update(organizations).set({ emergencyStop: false }).where(eq(organizations.id, organization.id));
  await audit(db, organization.id, who(user.id), "control.emergency_cleared", `org:${organization.id}`, {
    note: "Agents stay paused until someone resumes them.",
  });
  refresh();
}

/* ---------------------------- runs ---------------------------- */

async function ownProduct(organizationId: number, productId: number) {
  const db = await getDb();
  const [p] = await db
    .select({ id: products.id })
    .from(products)
    .where(and(eq(products.id, productId), eq(products.organizationId, organizationId)));
  if (!p) throw new Error("That product was not found.");
  return db;
}

export async function runCycleNow(productId: number): Promise<void> {
  const { user, organization } = await requireSession("editor");
  const db = await ownProduct(organization.id, productId);
  const id = await enqueue(
    db,
    "cycle.start",
    { organizationId: organization.id, productId, manual: true },
    { organizationId: organization.id, idempotencyKey: `cycle.start:manual:${productId}:${Math.floor(Date.now() / 60000)}`, priority: 5 },
  );
  await audit(db, organization.id, who(user.id), "cycle.run_now", `product:${productId}`, { jobId: id, alreadyQueued: id === null });
  refresh();
}

export async function runAgentNow(productId: number, agent: string): Promise<void> {
  const { user, organization } = await requireSession("editor");
  if (!(AGENTS as readonly string[]).includes(agent) || agent === "orchestrator") throw new Error("Unknown agent.");
  const db = await ownProduct(organization.id, productId);
  const id = await enqueue(
    db,
    "agent.run",
    { organizationId: organization.id, productId, agent: agent as AgentKind },
    { organizationId: organization.id, idempotencyKey: `agent.run:manual:${productId}:${agent}:${Math.floor(Date.now() / 60000)}`, priority: 5 },
  );
  await audit(db, organization.id, who(user.id), "agent.run_now", `product:${productId}`, { agent, jobId: id, alreadyQueued: id === null });
  refresh();
}

/** Form wrapper for the "Run now" selector (fields: productId, agent). */
export async function runAgentForm(formData: FormData): Promise<void> {
  const productId = Number(formData.get("productId"));
  if (!Number.isInteger(productId)) throw new Error("Choose a product.");
  await runAgentNow(productId, String(formData.get("agent") ?? ""));
}

/* ---------------------------- approvals ---------------------------- */

export async function approveAction(actionId: number): Promise<void> {
  const { user, organization } = await requireSession("editor");
  const db = await getDb();
  await decideAction(db, { organizationId: organization.id, actionId, userId: user.id, approve: true });
  refresh();
}

export async function rejectAction(actionId: number): Promise<void> {
  const { user, organization } = await requireSession("editor");
  const db = await getDb();
  await decideAction(db, { organizationId: organization.id, actionId, userId: user.id, approve: false });
  refresh();
}

/* ---------------------------- jobs ---------------------------- */

export async function cancelJobAction(jobId: number): Promise<void> {
  const { user, organization } = await requireSession("admin");
  const db = await getDb();
  const ok = await cancelJob(db, jobId, organization.id);
  if (ok) await audit(db, organization.id, who(user.id), "job.cancel", `job:${jobId}`);
  refresh();
}

export async function retryJobAction(jobId: number): Promise<void> {
  const { user, organization } = await requireSession("admin");
  const db = await getDb();
  const ok = await retryDeadJob(db, jobId, organization.id);
  if (ok) await audit(db, organization.id, who(user.id), "job.retry", `job:${jobId}`);
  refresh();
}

/* ---------------------------- sales ---------------------------- */

export async function setProspectStatus(id: number, status: string): Promise<void> {
  const { user, organization } = await requireSession("editor");
  if (!["suggested", "verified", "rejected"].includes(status)) throw new Error("Unknown status.");
  const db = await getDb();
  const rows = await db
    .update(prospects)
    .set({ status: status as "suggested" | "verified" | "rejected" })
    .where(and(eq(prospects.id, id), eq(prospects.organizationId, organization.id)))
    .returning({ id: prospects.id });
  if (rows.length) await audit(db, organization.id, who(user.id), "prospect.status", `prospect:${id}`, { status });
  refresh();
}

export async function setLeadStatus(id: number, status: string): Promise<void> {
  const { user, organization } = await requireSession("editor");
  if (!(LEAD_STATUSES as readonly string[]).includes(status)) throw new Error("Unknown status.");
  const db = await getDb();
  const rows = await db
    .update(leads)
    .set({ status: status as LeadStatus })
    .where(and(eq(leads.id, id), eq(leads.organizationId, organization.id)))
    .returning({ id: leads.id });
  if (rows.length) await audit(db, organization.id, who(user.id), "lead.status", `lead:${id}`, { status });
  refresh();
}

/** Form wrapper for the lead status select (fields: id, status). */
export async function setLeadStatusForm(formData: FormData): Promise<void> {
  await setLeadStatus(Number(formData.get("id")), String(formData.get("status") ?? ""));
}

/* ---------------------------- knowledge ---------------------------- */

export async function deleteKnowledge(id: number): Promise<void> {
  const { user, organization } = await requireSession("editor");
  const db = await getDb();
  const rows = await db
    .delete(knowledge)
    .where(and(eq(knowledge.id, id), eq(knowledge.organizationId, organization.id)))
    .returning({ id: knowledge.id });
  if (rows.length) await audit(db, organization.id, who(user.id), "knowledge.delete", `knowledge:${id}`);
  refresh();
}

const knowledgeSchema = z.object({
  productId: z.coerce.number().int().positive(),
  kind: z.enum(KNOWLEDGE_KINDS),
  title: z.string().trim().min(1, "Title is required").max(300),
  content: z.string().trim().max(8000).default(""),
  status: z.enum(["verified", "assumption"]),
  sourceUrl: z
    .string()
    .trim()
    .max(500)
    .refine((v) => v === "" || /^https?:\/\/\S+$/i.test(v), "Source must start with http:// or https://")
    .default(""),
});

export async function addKnowledgeManual(formData: FormData): Promise<void> {
  const { user, organization } = await requireSession("editor");
  const parsed = knowledgeSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "Check the form.");
  const v = parsed.data;
  if (v.status === "verified" && !v.sourceUrl) throw new Error("A verified item needs a source link. Mark it as an assumption if you have none.");
  const db = await ownProduct(organization.id, v.productId);
  const [row] = await db
    .insert(knowledge)
    .values({
      organizationId: organization.id,
      productId: v.productId,
      kind: v.kind,
      title: v.title,
      content: v.content,
      status: v.status,
      sourceUrl: v.sourceUrl,
      confidence: v.status === "verified" ? 80 : 40,
      createdBy: "user",
    })
    .returning({ id: knowledge.id });
  await audit(db, organization.id, who(user.id), "knowledge.add", `knowledge:${row.id}`, { kind: v.kind, status: v.status });
  refresh();
}
