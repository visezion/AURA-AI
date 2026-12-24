import { and, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { suppressions, type Organization } from "@/db/schema";

/** organizations.outreach plus the fields this module stores in the same JSON object. */
export type OutreachSettings = Organization["outreach"] & {
  dkimSelector?: string;
  /** Checklist items the owner confirmed (keys of OUTREACH_CHECKLIST). */
  checklist?: string[];
  pausedAt?: string;
  pausedReason?: string;
};

export const OUTREACH_CHECKLIST = [
  { key: "b2b_only", label: "I will only contact businesses and organisations (B2B), never private individuals." },
  { key: "role_only", label: "I will only use role addresses or contact forms published by the organisation itself." },
  { key: "opt_out", label: "Opt-outs are honoured immediately and no one who opted out is contacted again." },
  { key: "laws", label: "I reviewed the laws that apply to my country and my recipients' countries (for example CAN-SPAM, UK PECR, EU GDPR/ePrivacy)." },
  { key: "sender", label: "I am authorised to send email from the connected sending address, and the postal address above is mine." },
] as const;

/** Canada (CASL requires consent) and Germany (prior consent for B2B email in many cases) are blocked until the owner decides otherwise. */
export const DEFAULT_BLOCKED_COUNTRIES = ["CA", "DE"];
export const DEFAULT_DAILY_LIMIT = 5;
export const MAX_DAILY_LIMIT = 20;
export const MAX_STEPS = 2;
export const FOLLOW_UP_DAYS = 5;
export const RECONTACT_DAYS = 90;

export function settingsOf(org: Pick<Organization, "outreach">): OutreachSettings {
  return (org.outreach ?? {}) as OutreachSettings;
}

export const dailyLimitOf = (s: OutreachSettings): number => Math.min(MAX_DAILY_LIMIT, Math.max(1, Math.floor(s.dailyLimit ?? DEFAULT_DAILY_LIMIT)));
export const blockedCountriesOf = (s: OutreachSettings): string[] => (s.blockedCountries ?? DEFAULT_BLOCKED_COUNTRIES).map((c) => c.toUpperCase());

/** True when the address, or its @domain, is suppressed for this organisation. */
export async function isSuppressed(db: Db, organizationId: number, address: string): Promise<boolean> {
  const a = address.trim().toLowerCase();
  const domain = a.split("@")[1] ?? "";
  const rows = await db.select({ value: suppressions.value }).from(suppressions).where(eq(suppressions.organizationId, organizationId));
  return rows.some((r) => r.value === a || (domain && r.value === `@${domain}`));
}

export async function addSuppression(
  db: Db,
  organizationId: number,
  value: string,
  reason: "unsubscribe" | "bounce" | "complaint" | "manual" | "reply_not_interested",
): Promise<boolean> {
  const v = value.trim().toLowerCase();
  if (!/^@?[^\s@]+(@[^\s@]+)?$/.test(v) || !v.includes(".")) return false;
  const rows = await db.insert(suppressions).values({ organizationId, value: v, reason }).onConflictDoNothing().returning({ id: suppressions.id });
  return rows.length > 0;
}

export async function removeSuppression(db: Db, organizationId: number, id: number): Promise<boolean> {
  const rows = await db
    .delete(suppressions)
    .where(and(eq(suppressions.id, id), eq(suppressions.organizationId, organizationId)))
    .returning({ id: suppressions.id });
  return rows.length > 0;
}
