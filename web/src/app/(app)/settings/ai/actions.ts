"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb } from "@/db";
import { AGENTS, PROVIDER_KINDS, agentSettings, aiModels, aiProviders, organizations } from "@/db/schema";
import { checkProvider } from "@/server/ai/gateway";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";
import type { SessionContext } from "@/server/auth-core";
import { encryptSecret } from "@/server/crypto";

const who = (s: SessionContext) => ({ type: "user" as const, id: String(s.user.id) });
const refresh = () => revalidatePath("/settings/ai");
const str = (max: number) => z.string().trim().max(max);

const providerSchema = z.object({
  kind: z.enum(PROVIDER_KINDS),
  name: str(80).min(1, "Give the provider a name"),
  baseUrl: str(300).refine((v) => v === "" || /^https?:\/\/\S+$/i.test(v), "The address must start with http:// or https://"),
  apiKey: str(500),
  timeoutSeconds: z.coerce.number().int().min(5).max(300).default(60),
  maxRetries: z.coerce.number().int().min(0).max(5).default(2),
});

export type ActionState = { ok: boolean; message: string } | null;

export async function addProvider(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const s = await requireSession("admin");
  const parsed = providerSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "Check the form" };
  const d = parsed.data;
  if (d.kind !== "ollama" && !d.apiKey) return { ok: false, message: "This provider needs an API key." };
  if (d.kind === "openai_compatible" && !d.baseUrl) return { ok: false, message: "Enter the provider's base URL." };
  const confirmedFree = formData.get("billing") === "free" && formData.get("freeConfirm") === "on";
  if (formData.get("billing") === "free" && !confirmedFree) {
    return { ok: false, message: "Tick the box to confirm this provider does not charge per call, or choose paid." };
  }
  const db = await getDb();
  const [row] = await db
    .insert(aiProviders)
    .values({
      organizationId: s.organization.id,
      kind: d.kind,
      name: d.name,
      baseUrl: d.baseUrl.replace(/\/+$/, ""),
      encryptedKey: d.apiKey ? encryptSecret(d.apiKey) : null,
      billing: confirmedFree ? "free" : "paid",
      timeoutMs: d.timeoutSeconds * 1000,
      maxRetries: d.maxRetries,
    })
    .returning({ id: aiProviders.id });
  await audit(db, s.organization.id, who(s), "ai.provider.added", `provider:${row.id}`, {
    kind: d.kind,
    name: d.name,
    billing: confirmedFree ? "free" : "paid",
    keySaved: Boolean(d.apiKey),
  });
  refresh();
  return { ok: true, message: "Provider added. Test the connection next." };
}

export type TestState = { ok: boolean; message: string; models: string[] } | null;

export async function testProvider(providerId: number, _prev: TestState): Promise<TestState> {
  const s = await requireSession("admin");
  const db = await getDb();
  const result = await checkProvider(db, s.organization.id, providerId);
  await audit(db, s.organization.id, who(s), "ai.provider.tested", `provider:${providerId}`, { ok: result.ok });
  refresh();
  if (!result.ok) return { ok: false, message: result.error ?? "The check failed.", models: [] };
  return {
    ok: true,
    message: result.models.length ? `Connected. ${result.models.length} models found.` : "Connected, but the provider listed no models.",
    models: result.models.slice(0, 200),
  };
}

export async function setProviderEnabled(providerId: number, enabled: boolean) {
  const s = await requireSession("admin");
  const db = await getDb();
  await db
    .update(aiProviders)
    .set({ enabled })
    .where(and(eq(aiProviders.id, providerId), eq(aiProviders.organizationId, s.organization.id)));
  await audit(db, s.organization.id, who(s), enabled ? "ai.provider.enabled" : "ai.provider.disabled", `provider:${providerId}`);
  refresh();
}

export async function deleteProvider(providerId: number) {
  const s = await requireSession("admin");
  const db = await getDb();
  await db.delete(aiProviders).where(and(eq(aiProviders.id, providerId), eq(aiProviders.organizationId, s.organization.id)));
  await audit(db, s.organization.id, who(s), "ai.provider.deleted", `provider:${providerId}`);
  refresh();
}

const usd = z.coerce.number().min(0).max(100_000);
const modelSchema = z.object({
  model: str(200).min(1, "Enter the model id"),
  label: str(80),
  inputPrice: usd,
  outputPrice: usd,
  maxOutputTokens: z.coerce.number().int().min(16).max(200_000).default(2000),
});

export async function addModel(providerId: number, _prev: ActionState, formData: FormData): Promise<ActionState> {
  const s = await requireSession("admin");
  const parsed = modelSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "Check the form" };
  const d = parsed.data;
  const db = await getDb();
  const [provider] = await db
    .select({ id: aiProviders.id })
    .from(aiProviders)
    .where(and(eq(aiProviders.id, providerId), eq(aiProviders.organizationId, s.organization.id)));
  if (!provider) return { ok: false, message: "Provider not found." };
  const inserted = await db
    .insert(aiModels)
    .values({
      organizationId: s.organization.id,
      providerId,
      model: d.model,
      label: d.label,
      inputPricePerMTokMicros: Math.round(d.inputPrice * 1_000_000),
      outputPricePerMTokMicros: Math.round(d.outputPrice * 1_000_000),
      maxOutputTokens: d.maxOutputTokens,
    })
    .onConflictDoNothing()
    .returning({ id: aiModels.id });
  if (inserted.length === 0) return { ok: false, message: "That model is already added for this provider." };
  await audit(db, s.organization.id, who(s), "ai.model.added", `model:${inserted[0].id}`, {
    model: d.model,
    inputUsdPerMTok: d.inputPrice,
    outputUsdPerMTok: d.outputPrice,
  });
  refresh();
  return { ok: true, message: "Model added." };
}

export async function setModelEnabled(modelId: number, enabled: boolean) {
  const s = await requireSession("admin");
  const db = await getDb();
  await db
    .update(aiModels)
    .set({ enabled })
    .where(and(eq(aiModels.id, modelId), eq(aiModels.organizationId, s.organization.id)));
  await audit(db, s.organization.id, who(s), enabled ? "ai.model.enabled" : "ai.model.disabled", `model:${modelId}`);
  refresh();
}

export async function deleteModel(modelId: number) {
  const s = await requireSession("admin");
  const db = await getDb();
  await db.delete(aiModels).where(and(eq(aiModels.id, modelId), eq(aiModels.organizationId, s.organization.id)));
  await audit(db, s.organization.id, who(s), "ai.model.deleted", `model:${modelId}`);
  refresh();
}

const agentSchema = z.object({
  agent: z.enum(AGENTS),
  primary: z.string(),
  fallback: z.string(),
  maxTokens: z.coerce.number().int().min(16).max(100_000),
});

export async function saveAgentSetting(formData: FormData) {
  const s = await requireSession("admin");
  const d = agentSchema.parse(Object.fromEntries(formData));
  const db = await getDb();
  const orgModels = await db.select({ id: aiModels.id }).from(aiModels).where(eq(aiModels.organizationId, s.organization.id));
  const valid = new Set(orgModels.map((m) => m.id));
  const pick = (v: string) => {
    if (v === "") return null;
    const id = Number(v);
    if (!valid.has(id)) throw new Error("Unknown model");
    return id;
  };
  const values = {
    primaryModelId: pick(d.primary),
    fallbackModelId: pick(d.fallback),
    maxTokens: d.maxTokens,
    enabled: formData.get("enabled") === "on",
  };
  await db
    .insert(agentSettings)
    .values({ organizationId: s.organization.id, agent: d.agent, ...values })
    .onConflictDoUpdate({ target: [agentSettings.organizationId, agentSettings.agent], set: values });
  await audit(db, s.organization.id, who(s), "ai.agent.configured", `agent:${d.agent}`, values);
  refresh();
}

export async function saveBudget(formData: FormData) {
  const s = await requireSession("owner");
  const d = z
    .object({ daily: z.coerce.number().min(0).max(1_000_000), monthly: z.coerce.number().min(0).max(10_000_000) })
    .parse(Object.fromEntries(formData));
  const db = await getDb();
  const daily = Math.round(d.daily * 1_000_000);
  const monthly = Math.round(d.monthly * 1_000_000);
  await db
    .update(organizations)
    .set({ aiDailyBudgetMicros: daily, aiMonthlyBudgetMicros: monthly })
    .where(eq(organizations.id, s.organization.id));
  await audit(db, s.organization.id, who(s), "ai.budget.updated", "", { dailyUsd: d.daily, monthlyUsd: d.monthly });
  refresh();
}
