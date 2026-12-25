"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb } from "@/db";
import { AGENTS, products, type AssistantMessage } from "@/db/schema";
import { and, eq } from "drizzle-orm";
import { requireSession } from "@/server/auth";
import { rateLimit } from "@/server/rate-limit";
import { MAX_QUESTION, answerQuestion, briefOwner, clearHistory, saveMessage } from "@/server/assistant/answer";

const Input = z.object({
  question: z.string().trim().min(1, "Type a question first.").max(MAX_QUESTION, `Keep the question under ${MAX_QUESTION} characters.`),
  agent: z.enum(AGENTS).nullable().default(null),
  productId: z.number().int().positive().nullable().default(null),
  days: z.union([z.literal(1), z.literal(7), z.literal(30)]).default(1),
});

export type AskResult = { ok: true; user: AssistantMessage; assistant: AssistantMessage } | { ok: false; message: string };

/** Read-only: gathers the organization's data and reports. Never changes settings or triggers agent work. */
export async function askAgents(raw: unknown): Promise<AskResult> {
  const { user, organization } = await requireSession("viewer");
  const parsed = Input.safeParse(raw);
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "Invalid question." };
  const { question, agent, productId, days } = parsed.data;
  const db = await getDb();
  if (!(await rateLimit(db, `assistant:${user.id}`, 20, 10 * 60))) return { ok: false, message: "Too many questions. Please wait a few minutes." };
  if (productId != null) {
    const [p] = await db.select({ id: products.id }).from(products).where(and(eq(products.id, productId), eq(products.organizationId, organization.id)));
    if (!p) return { ok: false, message: "That product was not found." };
  }
  const userMsg = await saveMessage(db, { organizationId: organization.id, userId: user.id, role: "user", content: question });
  let result;
  try {
    result = await answerQuestion(db, { organizationId: organization.id, userId: user.id, question, scope: { agent, productId, days } });
  } catch (e) {
    return { ok: false, message: `The update could not be built: ${(e as Error).message.slice(0, 200)}` };
  }
  const assistantMsg = await saveMessage(db, {
    organizationId: organization.id,
    userId: user.id,
    role: "assistant",
    content: result.answer,
    meta: { mode: result.mode, note: result.note, model: result.model ?? null, agent, productId, days },
  });
  return { ok: true, user: userMsg, assistant: assistantMsg };
}

/** The CMO's brief of everything since the previous one. Read-only, like every answer here. */
export async function briefMe(): Promise<AskResult> {
  const { user, organization } = await requireSession("viewer");
  const db = await getDb();
  if (!(await rateLimit(db, `assistant:${user.id}`, 20, 10 * 60))) return { ok: false, message: "Too many questions. Please wait a few minutes." };
  let result;
  try {
    result = await briefOwner(db, { organizationId: organization.id, userId: user.id });
  } catch (e) {
    return { ok: false, message: `The brief could not be built: ${(e as Error).message.slice(0, 200)}` };
  }
  const label = result.days === 1 ? "Brief me on the last 24 hours." : `Brief me on the last ${result.days} days.`;
  const userMsg = await saveMessage(db, { organizationId: organization.id, userId: user.id, role: "user", content: label, meta: { kind: "brief_request" } });
  const assistantMsg = await saveMessage(db, {
    organizationId: organization.id,
    userId: user.id,
    role: "assistant",
    content: result.answer,
    meta: { kind: "brief", mode: result.mode, note: result.note, model: result.model ?? null, days: result.days },
  });
  return { ok: true, user: userMsg, assistant: assistantMsg };
}

export async function clearAssistantHistory(): Promise<void> {
  const { user, organization } = await requireSession("viewer");
  await clearHistory(await getDb(), organization.id, user.id);
  revalidatePath("/talk");
}
