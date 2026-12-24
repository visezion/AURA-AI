"use server";

import crypto from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb, type Db } from "@/db";
import { MODES, OPPORTUNITY_CRITERIA, ROLES, memberships, organizations, sessions, users, type Role } from "@/db/schema";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";
import { hasRole, validatePasswordStrength, type SessionContext } from "@/server/auth-core";
import { hashPassword } from "@/server/crypto";

const who = (s: SessionContext) => ({ type: "user" as const, id: String(s.user.id) });
const refresh = () => revalidatePath("/", "layout");

export type OrgState = { ok: boolean; message: string; tempPassword?: string } | null;

export async function setMode(_prev: OrgState, formData: FormData): Promise<OrgState> {
  const s = await requireSession("admin");
  const parsed = z.object({ mode: z.enum(MODES), confirmName: z.string().default("") }).safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: "Choose a mode." };
  const { mode, confirmName } = parsed.data;
  if (mode === "autonomous" && confirmName.trim() !== s.organization.name) {
    return { ok: false, message: "To switch to autonomous mode, type the organization name exactly." };
  }
  const db = await getDb();
  await db.update(organizations).set({ mode }).where(eq(organizations.id, s.organization.id));
  await audit(db, s.organization.id, who(s), "organization.mode.changed", "", { from: s.organization.mode, to: mode });
  refresh();
  return { ok: true, message: `Mode changed to ${mode.replace("_", " ")}.` };
}

export async function setTimezone(_prev: OrgState, formData: FormData): Promise<OrgState> {
  const s = await requireSession("admin");
  const tz = String(formData.get("timezone") ?? "").trim();
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
  } catch {
    return { ok: false, message: "That is not a valid time zone. Use a name like Europe/London." };
  }
  const db = await getDb();
  await db.update(organizations).set({ timezone: tz }).where(eq(organizations.id, s.organization.id));
  await audit(db, s.organization.id, who(s), "organization.timezone.changed", "", { timezone: tz });
  refresh();
  return { ok: true, message: "Time zone saved." };
}

/** Only a person (the owner) can change what AURA is allowed to do; agents never call this. */
export async function setAutonomy(_prev: OrgState, formData: FormData): Promise<OrgState> {
  const s = await requireSession("owner");
  const parsed = z.object({ level: z.coerce.number().int().min(1).max(5) }).safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: "Choose a level from 1 to 5." };
  const db = await getDb();
  await db.update(organizations).set({ autonomyLevel: parsed.data.level }).where(eq(organizations.id, s.organization.id));
  await audit(db, s.organization.id, who(s), "organization.autonomy.changed", "", { from: s.organization.autonomyLevel, to: parsed.data.level });
  refresh();
  return { ok: true, message: `Autonomy level set to ${parsed.data.level}.` };
}

export async function setZeroBudget(_prev: OrgState, formData: FormData): Promise<OrgState> {
  const s = await requireSession("owner");
  const on = formData.get("zeroBudget") === "on";
  const db = await getDb();
  await db.update(organizations).set({ zeroBudget: on }).where(eq(organizations.id, s.organization.id));
  await audit(db, s.organization.id, who(s), "organization.zero_budget.changed", "", { from: s.organization.zeroBudget, to: on });
  refresh();
  return { ok: true, message: on ? "Zero-budget mode is on." : "Zero-budget mode is off. Paid channels still need your explicit budgets and approvals." };
}

export async function setScoringWeights(_prev: OrgState, formData: FormData): Promise<OrgState> {
  const s = await requireSession("admin");
  const reset = formData.get("intent") === "reset";
  const weights: Record<string, number> = {};
  if (!reset) {
    for (const c of OPPORTUNITY_CRITERIA) {
      const n = Number(formData.get(c));
      if (!Number.isFinite(n)) return { ok: false, message: `Enter a number from 0 to 10 for ${c}.` };
      weights[c] = Math.max(0, Math.min(10, Math.round(n * 10) / 10));
    }
  }
  const db = await getDb();
  await db.update(organizations).set({ scoringWeights: weights }).where(eq(organizations.id, s.organization.id));
  await audit(db, s.organization.id, who(s), reset ? "organization.scoring_weights.reset" : "organization.scoring_weights.changed", "", { weights });
  refresh();
  return { ok: true, message: reset ? "Scoring weights reset to defaults. Re-run “Score opportunities” to apply them." : "Scoring weights saved. Re-run “Score opportunities” to apply them." };
}

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789-_!#";
function generatePassword(): string {
  for (;;) {
    const bytes = crypto.randomBytes(16);
    let out = "";
    for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
    if (validatePasswordStrength(out) === null && /[a-z]/.test(out) && /[A-Z]/.test(out) && /[0-9]/.test(out)) return out;
  }
}

/** Roles the actor may hand out: owners any, admins up to admin. */
function assignable(actor: Role, target: Role): boolean {
  return actor === "owner" || (actor === "admin" && target !== "owner");
}

export async function inviteMember(_prev: OrgState, formData: FormData): Promise<OrgState> {
  const s = await requireSession("admin");
  const parsed = z
    .object({ email: z.email("Enter a valid email address").max(254), name: z.string().trim().max(120), role: z.enum(ROLES) })
    .safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "Check the form" };
  const { name, role } = parsed.data;
  const email = parsed.data.email.toLowerCase();
  if (!assignable(s.role, role)) return { ok: false, message: "Only an owner can add another owner." };
  const db = await getDb();
  const orgId = s.organization.id;
  const [existing] = await db.select().from(users).where(eq(users.email, email));
  if (existing) {
    const [already] = await db
      .select()
      .from(memberships)
      .where(and(eq(memberships.userId, existing.id), eq(memberships.organizationId, orgId)));
    if (already) return { ok: false, message: "That person is already a member." };
    await db.insert(memberships).values({ userId: existing.id, organizationId: orgId, role });
    await audit(db, orgId, who(s), "member.added", `user:${existing.id}`, { email, role, existingAccount: true });
    refresh();
    return { ok: true, message: `${email} already had an account and now has access as ${role}. They sign in with their existing password.` };
  }
  const tempPassword = generatePassword();
  const [user] = await db
    .insert(users)
    .values({ email, name, passwordHash: await hashPassword(tempPassword) })
    .returning({ id: users.id });
  await db.insert(memberships).values({ userId: user.id, organizationId: orgId, role });
  await audit(db, orgId, who(s), "member.invited", `user:${user.id}`, { email, role });
  refresh();
  return { ok: true, message: `Account created for ${email}. Share this temporary password securely; it is shown only once.`, tempPassword };
}

async function ownerCount(db: Db, orgId: number): Promise<number> {
  const [r] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(memberships)
    .where(and(eq(memberships.organizationId, orgId), eq(memberships.role, "owner")));
  return r.n;
}

export async function changeRole(userId: number, formData: FormData) {
  const s = await requireSession("admin");
  const role = z.enum(ROLES).parse(formData.get("role"));
  const db = await getDb();
  const orgId = s.organization.id;
  const [target] = await db
    .select()
    .from(memberships)
    .where(and(eq(memberships.userId, userId), eq(memberships.organizationId, orgId)));
  if (!target) throw new Error("Member not found");
  if (!assignable(s.role, role) || !assignable(s.role, target.role)) throw new Error("Only an owner can change an owner's role.");
  if (target.role === "owner" && role !== "owner" && (await ownerCount(db, orgId)) <= 1) {
    throw new Error("You cannot demote the last owner.");
  }
  await db
    .update(memberships)
    .set({ role })
    .where(and(eq(memberships.userId, userId), eq(memberships.organizationId, orgId)));
  await audit(db, orgId, who(s), "member.role.changed", `user:${userId}`, { from: target.role, to: role });
  refresh();
}

export async function removeMember(userId: number) {
  const s = await requireSession("admin");
  const db = await getDb();
  const orgId = s.organization.id;
  const [target] = await db
    .select()
    .from(memberships)
    .where(and(eq(memberships.userId, userId), eq(memberships.organizationId, orgId)));
  if (!target) throw new Error("Member not found");
  if (!hasRole(s.role, "owner") && target.role === "owner") throw new Error("Only an owner can remove an owner.");
  if (target.role === "owner" && (await ownerCount(db, orgId)) <= 1) throw new Error("You cannot remove the last owner.");
  await db.delete(memberships).where(and(eq(memberships.userId, userId), eq(memberships.organizationId, orgId)));
  await db.delete(sessions).where(and(eq(sessions.userId, userId), eq(sessions.organizationId, orgId)));
  await audit(db, orgId, who(s), "member.removed", `user:${userId}`, { role: target.role });
  refresh();
}
