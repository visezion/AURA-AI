import { and, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { conversions, experiments, posts, trackedLinks, type ConversionKind } from "@/db/schema";

export type ConversionSource = "api" | "landing" | "manual";

export type RecordInput = {
  organizationId: number;
  productId: number;
  kind: ConversionKind;
  /** Major units (e.g. dollars). Refunds are stored negative. */
  value?: number;
  currency?: string;
  occurredAt?: Date;
  source: ConversionSource;
  externalId: string;
  auraRef?: string | null;
  utm?: { source?: string; medium?: string; campaign?: string; content?: string };
  note?: string;
  createdBy?: string;
  /** AURA-hosted page the conversion came from (landing/article). */
  pageId?: number | null;
  /** True only when AURA verified an HMAC signature on the event. */
  signed?: boolean;
};

const CODE_RE = /^[0-9A-Za-z]{4,32}$/;
const clip = (v: string | undefined | null, n = 120) => (v ?? "").trim().slice(0, n);

export function toMicros(value: number, kind: ConversionKind): number {
  const m = Math.round(Math.abs(value) * 1_000_000);
  return kind === "refund" ? -m : m;
}

/** Finds the post, channel and strategy for a tracked-link code of the same org and product. */
export async function resolveAttribution(db: Db, organizationId: number, productId: number, code: string | null | undefined) {
  if (!code || !CODE_RE.test(code)) return null;
  const [link] = await db
    .select()
    .from(trackedLinks)
    .where(and(eq(trackedLinks.code, code), eq(trackedLinks.organizationId, organizationId)));
  if (!link || link.productId !== productId) return null;
  let channel: string | null = null;
  let strategyId: number | null = null;
  if (link.postId) {
    const [post] = await db.select({ channel: posts.channel }).from(posts).where(eq(posts.id, link.postId));
    channel = post?.channel ?? null;
    const exps = await db
      .select({ strategyId: experiments.strategyId, variants: experiments.variants })
      .from(experiments)
      .where(and(eq(experiments.organizationId, organizationId), eq(experiments.productId, productId)));
    strategyId = exps.find((e) => e.strategyId && e.variants.some((v) => v.postIds?.includes(link.postId!)))?.strategyId ?? null;
  }
  return { code: link.code, postId: link.postId, channel, strategyId, utm: link.utm ?? {} };
}

/** Inserts one conversion. Idempotent on (organization, source, externalId). */
export async function recordConversion(db: Db, input: RecordInput): Promise<{ id: number; duplicate: boolean }> {
  const find = async () => {
    const [row] = await db
      .select({ id: conversions.id })
      .from(conversions)
      .where(
        and(
          eq(conversions.organizationId, input.organizationId),
          eq(conversions.source, input.source),
          eq(conversions.externalId, input.externalId),
        ),
      );
    return row;
  };
  const existing = await find();
  if (existing) return { id: existing.id, duplicate: true };

  const ref = clip(input.auraRef, 32) || clip(input.utm?.content, 32);
  const attr = await resolveAttribution(db, input.organizationId, input.productId, ref);
  const stored = (given: string | undefined, key: string) => clip(given) || clip(attr?.utm[key]);
  const [row] = await db
    .insert(conversions)
    .values({
      organizationId: input.organizationId,
      productId: input.productId,
      kind: input.kind,
      valueMicros: toMicros(input.value ?? 0, input.kind),
      currency: (input.currency ?? "USD").toUpperCase(),
      occurredAt: input.occurredAt ?? new Date(),
      source: input.source,
      externalId: input.externalId,
      trackedLinkCode: attr?.code ?? null,
      postId: attr?.postId ?? null,
      channel: attr?.channel ?? null,
      strategyId: attr?.strategyId ?? null,
      utmSource: stored(input.utm?.source, "utm_source"),
      utmMedium: stored(input.utm?.medium, "utm_medium"),
      utmCampaign: stored(input.utm?.campaign, "utm_campaign"),
      utmContent: stored(input.utm?.content, "utm_content"),
      note: clip(input.note, 500),
      createdBy: clip(input.createdBy, 254),
      pageId: input.pageId ?? null,
      signed: input.signed ?? false,
    })
    .onConflictDoNothing()
    .returning({ id: conversions.id });
  if (row) return { id: row.id, duplicate: false };
  const again = await find();
  return { id: again!.id, duplicate: true };
}

export type LandingAttribution = { auraRef?: string; utmSource?: string; utmMedium?: string; utmCampaign?: string; utmContent?: string };

/** Records the sign-up as a conversion (value 0). Only attribution values from the landing URL are kept; nothing identifying. */
export async function recordSignupConversion(
  db: Db,
  input: { organizationId: number; productId: number; leadId: number; attribution?: LandingAttribution },
) {
  const a = input.attribution ?? {};
  return recordConversion(db, {
    organizationId: input.organizationId,
    productId: input.productId,
    kind: "signup",
    value: 0,
    source: "landing",
    externalId: `lead:${input.leadId}`,
    auraRef: a.auraRef,
    utm: { source: a.utmSource, medium: a.utmMedium, campaign: a.utmCampaign, content: a.utmContent },
  });
}
