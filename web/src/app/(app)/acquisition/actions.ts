"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { getDb } from "@/db";
import { businesses, inboundMessages, organizations, products } from "@/db/schema";
import { normalizeCountry } from "@/server/acquisition/contacts";
import { parseImport, queueResearchImport } from "@/server/acquisition/import";
import { suggestReply } from "@/server/acquisition/inbox";
import { statusFor } from "@/server/acquisition/qualify";
import { editOutreachMessage, sendDueOutreach, setOutreachStatus } from "@/server/acquisition/send";
import { DEFAULT_BLOCKED_COUNTRIES, MAX_DAILY_LIMIT, OUTREACH_CHECKLIST, addSuppression, removeSuppression, settingsOf, type OutreachSettings } from "@/server/acquisition/settings";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";
import { queueIntelTask, type IntelTask } from "@/server/intel/tasks";

const id = z.coerce.number().int().positive();
const actor = (s: Awaited<ReturnType<typeof requireSession>>) => ({ type: "user" as const, id: String(s.user.id) });
const done = () => revalidatePath("/acquisition");

export async function queueAcquisitionTask(formData: FormData): Promise<void> {
  const s = await requireSession("admin");
  const task = z.enum(["business_discovery", "outreach", "inbox"]).parse(formData.get("task")) as IntelTask;
  const productId = id.parse(formData.get("productId"));
  const db = await getDb();
  const [p] = await db.select({ id: products.id }).from(products).where(and(eq(products.id, productId), eq(products.organizationId, s.organization.id)));
  if (!p) throw new Error("Product not found");
  await queueIntelTask(db, { organizationId: s.organization.id, productId, task });
  await audit(db, s.organization.id, actor(s), "acquisition.task.queued", `product:${productId}`, { task });
  done();
}

/** Admin: organisations from outside research (pasted JSON). Each is re-checked and qualified by the discovery pipeline. */
export async function importResearch(formData: FormData): Promise<void> {
  const s = await requireSession("admin");
  const productId = id.parse(formData.get("productId"));
  const db = await getDb();
  const [p] = await db.select({ id: products.id }).from(products).where(and(eq(products.id, productId), eq(products.organizationId, s.organization.id)));
  if (!p) throw new Error("Product not found");
  const file = formData.get("file");
  const text = file instanceof File && file.size > 0 ? await file.text() : String(formData.get("json") ?? "");
  if (text.length > 2_000_000) throw new Error("That file is too large (2 MB at most).");
  const { records, skipped } = parseImport(text);
  const jobs = records.length ? await queueResearchImport(db, s.organization.id, productId, records) : 0;
  await audit(db, s.organization.id, actor(s), "acquisition.research.imported", `product:${productId}`, { organisations: records.length, skipped: skipped.length, jobs });
  done();
  redirect(`/acquisition?tab=businesses&product=${productId}&imported=${records.length}&skipped=${skipped.length}`);
}

async function setBusiness(businessId: number, change: (b: typeof businesses.$inferSelect) => Partial<typeof businesses.$inferInsert>, action: string) {
  const s = await requireSession("admin");
  const db = await getDb();
  const [b] = await db.select().from(businesses).where(and(eq(businesses.id, businessId), eq(businesses.organizationId, s.organization.id)));
  if (!b) throw new Error("Business not found");
  await db.update(businesses).set({ ...change(b), updatedAt: new Date() }).where(and(eq(businesses.id, b.id), eq(businesses.organizationId, s.organization.id)));
  await audit(db, s.organization.id, actor(s), action, `business:${b.id}`, {});
  done();
}

export async function verifyBusiness(formData: FormData): Promise<void> {
  await setBusiness(id.parse(formData.get("id")), (b) => ({ verification: "verified", status: statusFor(b.score, "verified", b.status) }), "business.verified");
}
export async function rejectBusiness(formData: FormData): Promise<void> {
  await setBusiness(id.parse(formData.get("id")), () => ({ verification: "rejected", status: "dismissed" }), "business.rejected");
}
export async function dismissBusiness(formData: FormData): Promise<void> {
  await setBusiness(id.parse(formData.get("id")), () => ({ status: "dismissed" }), "business.dismissed");
}
export async function setBusinessCountry(formData: FormData): Promise<void> {
  const country = normalizeCountry(String(formData.get("country") ?? ""));
  if (!country) throw new Error("Enter a two-letter country code, for example US or GB.");
  await setBusiness(id.parse(formData.get("id")), () => ({ country }), "business.country.set");
}

/** Owner only: sender identity, postal address, legal confirmations, limits. Switching on needs everything complete. */
export async function saveOutreachSettings(formData: FormData): Promise<void> {
  const s = await requireSession("owner");
  const db = await getDb();
  const prev = settingsOf(s.organization);
  const ticked = new Set(formData.getAll("checklist").map(String));
  const checklist = OUTREACH_CHECKLIST.map((c) => c.key).filter((k) => ticked.has(k));
  const allTicked = checklist.length === OUTREACH_CHECKLIST.length;
  const senderName = String(formData.get("senderName") ?? "").trim().slice(0, 120);
  const postalAddress = String(formData.get("postalAddress") ?? "").trim().slice(0, 400);
  const limit = Math.min(MAX_DAILY_LIMIT, Math.max(1, Math.floor(Number(formData.get("dailyLimit")) || 5)));
  const blockedRaw = String(formData.get("blockedCountries") ?? "");
  const blockedCountries = blockedRaw.trim()
    ? [...new Set(blockedRaw.split(/[\s,;]+/).map((c) => normalizeCountry(c)).filter(Boolean))]
    : formData.has("blockedCountries")
      ? []
      : DEFAULT_BLOCKED_COUNTRIES;
  const wantEnabled = formData.get("enabled") === "on";
  const complete = allTicked && !!senderName && postalAddress.length >= 10;
  const enabled = wantEnabled && complete;
  const next: OutreachSettings = {
    ...prev,
    enabled,
    senderName,
    postalAddress,
    dailyLimit: limit,
    blockedCountries,
    dkimSelector: String(formData.get("dkimSelector") ?? "").trim().slice(0, 63),
    checklist,
    confirmedAt: allTicked ? (prev.confirmedAt && JSON.stringify(prev.checklist) === JSON.stringify(checklist) ? prev.confirmedAt : new Date().toISOString()) : undefined,
    confirmedBy: allTicked ? s.user.id : undefined,
  };
  if (enabled) {
    delete next.pausedAt;
    delete next.pausedReason;
  }
  await db.update(organizations).set({ outreach: next }).where(eq(organizations.id, s.organization.id));
  await audit(db, s.organization.id, actor(s), "outreach.settings.updated", "organization", { enabled, dailyLimit: limit, blockedCountries, confirmed: allTicked });
  done();
}

export async function approveOutreach(formData: FormData): Promise<void> {
  const s = await requireSession("admin");
  const db = await getDb();
  const mid = id.parse(formData.get("id"));
  if (!(await setOutreachStatus(db, s.organization.id, mid, ["draft"], "approved"))) throw new Error("Message not found or not waiting for approval.");
  await audit(db, s.organization.id, actor(s), "outreach.approved", `outreach:${mid}`, {});
  done();
}

export async function cancelOutreach(formData: FormData): Promise<void> {
  const s = await requireSession("admin");
  const db = await getDb();
  const mid = id.parse(formData.get("id"));
  if (!(await setOutreachStatus(db, s.organization.id, mid, ["draft", "approved", "queued", "blocked"], "cancelled"))) throw new Error("Message not found.");
  await audit(db, s.organization.id, actor(s), "outreach.cancelled", `outreach:${mid}`, {});
  done();
}

export async function editOutreach(formData: FormData): Promise<void> {
  const s = await requireSession("admin");
  const db = await getDb();
  const mid = id.parse(formData.get("id"));
  const subject = z.string().min(3).max(60).parse(String(formData.get("subject") ?? "").trim());
  const text = z.string().min(20).max(4000).parse(String(formData.get("text") ?? "").trim());
  if (!(await editOutreachMessage(db, s.organization, mid, { subject, text }))) throw new Error("Message not found or already sent.");
  await audit(db, s.organization.id, actor(s), "outreach.edited", `outreach:${mid}`, {});
  done();
}

/** Sends this organisation's approved messages now (readiness, policy and limits still apply). */
export async function sendApprovedNow(): Promise<void> {
  const s = await requireSession("admin");
  const db = await getDb();
  const r = await sendDueOutreach(db, { organizationId: s.organization.id });
  await audit(db, s.organization.id, actor(s), "outreach.send_now", "organization", { sent: r.sent, blocked: r.blocked, deferred: r.deferred, failed: r.failed });
  done();
}

export async function markInboundHandled(formData: FormData): Promise<void> {
  const s = await requireSession("admin");
  const db = await getDb();
  const rows = await db
    .update(inboundMessages)
    .set({ handledAt: new Date() })
    .where(and(eq(inboundMessages.id, id.parse(formData.get("id"))), eq(inboundMessages.organizationId, s.organization.id)))
    .returning({ id: inboundMessages.id });
  if (!rows.length) throw new Error("Message not found");
  done();
}

export async function draftReply(formData: FormData): Promise<void> {
  const s = await requireSession("admin");
  const db = await getDb();
  await suggestReply(db, s.organization.id, id.parse(formData.get("id")));
  done();
}

export async function addManualSuppression(formData: FormData): Promise<void> {
  const s = await requireSession("admin");
  const db = await getDb();
  const value = z.string().min(4).max(200).parse(String(formData.get("value") ?? ""));
  if (!(await addSuppression(db, s.organization.id, value, "manual"))) throw new Error("Enter an email address or a domain such as @example.com (already listed addresses are ignored).");
  await audit(db, s.organization.id, actor(s), "suppression.added", "suppression", { reason: "manual" });
  done();
}

export async function deleteSuppression(formData: FormData): Promise<void> {
  const s = await requireSession("owner");
  const db = await getDb();
  const sid = id.parse(formData.get("id"));
  if (!(await removeSuppression(db, s.organization.id, sid))) throw new Error("Not found");
  await audit(db, s.organization.id, actor(s), "suppression.removed", `suppression:${sid}`, {});
  done();
}
