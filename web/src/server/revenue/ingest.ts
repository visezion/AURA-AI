import crypto from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { getSystemDb, type Db } from "@/db";
import { CONVERSION_KINDS, pages, products, trafficDaily } from "@/db/schema";
import { authenticateApiKey, isActiveApiKey, type ApiScope } from "@/server/api-keys";
import { rateLimit } from "@/server/rate-limit";
import { recordConversion } from "@/server/revenue/record";

const DAY = 86_400_000;
export const MAX_BATCH = 100;
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export const json = (data: unknown, status: number, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });

/* ------------------------------------------------------------------ */
/* Signatures                                                           */
/* ------------------------------------------------------------------ */

/** The header value a sender must produce: `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, `${t}.${rawBody}`)>`. */
export function signBody(secret: string, rawBody: string, tSeconds: number): string {
  const v1 = crypto.createHmac("sha256", secret).update(`${tSeconds}.${rawBody}`).digest("hex");
  return `t=${tSeconds},v1=${v1}`;
}

export type SignatureCheck = { ok: true } | { ok: false; reason: "missing" | "malformed" | "expired" | "mismatch" };

export function verifySignature(secret: string, header: string | null, rawBody: string, nowMs = Date.now()): SignatureCheck {
  if (!header) return { ok: false, reason: "missing" };
  const parts = Object.fromEntries(
    header.split(",").map((p) => {
      const i = p.indexOf("=");
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    }),
  ) as Record<string, string>;
  const t = Number(parts.t);
  const v1 = parts.v1 ?? "";
  if (!Number.isInteger(t) || !/^[0-9a-f]{64}$/i.test(v1)) return { ok: false, reason: "malformed" };
  if (Math.abs(nowMs / 1000 - t) > SIGNATURE_TOLERANCE_SECONDS) return { ok: false, reason: "expired" };
  const expected = crypto.createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  const given = Buffer.from(v1, "hex");
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return { ok: false, reason: "mismatch" };
  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* Event schema                                                         */
/* ------------------------------------------------------------------ */

const utmSchema = z.object({
  source: z.string().max(120).optional(),
  medium: z.string().max(120).optional(),
  campaign: z.string().max(120).optional(),
  content: z.string().max(120).optional(),
});

const eventBase = z.object({
  product: z.union([z.string().trim().min(1).max(100), z.number().int().positive()]),
  kind: z.enum(CONVERSION_KINDS),
  externalId: z.string().trim().min(1).max(200).optional(),
  value: z.number().finite().min(0).max(1e12).optional(),
  currency: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{3}$/, "currency must be a 3-letter ISO 4217 code")
    .default("USD"),
  occurredAt: z.iso.datetime({ offset: true }).optional(),
  auraRef: z.string().trim().max(32).optional(),
  utm: utmSchema.optional(),
  /** Path of the page (visits) or page the event came from. */
  page: z.string().trim().max(300).optional(),
  /** AURA page id and experiment variant (landing experiments). */
  pageId: z.number().int().positive().optional(),
  variant: z.string().trim().max(40).optional(),
  note: z.string().max(500).optional(),
});

export const eventSchema = eventBase.refine((e) => e.kind === "visit" || !!e.externalId, {
  path: ["externalId"],
  message: "externalId is required for every kind except visit",
});
export const strictEventSchema = eventBase.refine((e) => !!e.externalId, { path: ["externalId"], message: "externalId is required" });
export type IngestEvent = z.infer<typeof eventBase>;

/* ------------------------------------------------------------------ */
/* Ingest                                                               */
/* ------------------------------------------------------------------ */

export type EventResult =
  | { index: number; status: "created"; id: number }
  | { index: number; status: "duplicate"; id: number }
  | { index: number; status: "visit" }
  | { index: number; status: "error"; error: string; code: number };

export const cleanPath = (p: string | undefined | null): string => {
  let s = (p ?? "").trim();
  s = s.replace(/^[a-z]+:\/\/[^/]+/i, "").split(/[?#]/)[0] ?? "";
  if (!s.startsWith("/")) s = `/${s}`;
  return s.slice(0, 200);
};

/** Adds one to the day's counter for (product, path, source, medium, campaign). No visitor row is stored. */
export async function countVisit(
  db: Db,
  v: { organizationId: number; productId: number; path: string; source?: string; medium?: string; campaign?: string; at?: Date },
): Promise<void> {
  const clip = (x: string | undefined) => (x ?? "").trim().toLowerCase().slice(0, 120);
  await db
    .insert(trafficDaily)
    .values({
      organizationId: v.organizationId,
      productId: v.productId,
      day: (v.at ?? new Date()).toISOString().slice(0, 10),
      path: cleanPath(v.path),
      pageId: 0,
      variantKey: "",
      source: clip(v.source),
      medium: clip(v.medium),
      campaign: clip(v.campaign),
      origin: "sdk",
      visits: 1,
    })
    .onConflictDoUpdate({
      target: [trafficDaily.productId, trafficDaily.day, trafficDaily.path, trafficDaily.variantKey, trafficDaily.source, trafficDaily.medium, trafficDaily.campaign, trafficDaily.origin],
      set: { visits: sqlInc() },
    });
}
const sqlInc = () => sql`${trafficDaily.visits} + 1`;

export async function findProduct(db: Db, organizationId: number, ref: string | number): Promise<{ id: number; url: string } | null> {
  const byId = typeof ref === "number" || /^\d+$/.test(String(ref));
  const [p] = await db
    .select({ id: products.id, url: products.url })
    .from(products)
    .where(and(eq(products.organizationId, organizationId), byId ? eq(products.id, Number(ref)) : eq(products.slug, String(ref))));
  return p ?? null;
}

const err = (index: number, error: string, code: number): EventResult => ({ index, status: "error", error, code });

export async function ingestEvents(db: Db, organizationId: number, events: IngestEvent[], opts: { signed: boolean }): Promise<EventResult[]> {
  const out: EventResult[] = [];
  const productCache = new Map<string, { id: number; url: string } | null>();
  for (const [index, e] of events.entries()) {
    let occurredAt: Date | undefined;
    if (e.occurredAt) {
      occurredAt = new Date(e.occurredAt);
      const now = Date.now();
      if (occurredAt.getTime() > now + 5 * 60_000) {
        out.push(err(index, "occurredAt is in the future.", 422));
        continue;
      }
      if (occurredAt.getTime() < now - 400 * DAY) {
        out.push(err(index, "occurredAt is older than 400 days.", 422));
        continue;
      }
    }
    const ck = String(e.product);
    if (!productCache.has(ck)) productCache.set(ck, await findProduct(db, organizationId, e.product));
    const product = productCache.get(ck);
    if (!product) {
      out.push(err(index, "Product not found.", 404));
      continue;
    }
    if (e.kind === "visit") {
      await countVisit(db, {
        organizationId,
        productId: product.id,
        path: e.page ?? "/",
        source: e.utm?.source,
        medium: e.utm?.medium,
        campaign: e.utm?.campaign,
        at: occurredAt,
      });
      out.push({ index, status: "visit" });
      continue;
    }
    let pageId: number | null = null;
    if (e.pageId) {
      const [pg] = await db
        .select({ id: pages.id })
        .from(pages)
        .where(and(eq(pages.id, e.pageId), eq(pages.organizationId, organizationId), eq(pages.productId, product.id)));
      if (!pg) {
        out.push(err(index, "pageId does not belong to this product.", 422));
        continue;
      }
      pageId = pg.id;
    }
    const note = [e.variant ? `variant:${e.variant}` : "", e.note ?? ""].filter(Boolean).join(" ").slice(0, 500);
    const r = await recordConversion(db, {
      organizationId,
      productId: product.id,
      kind: e.kind,
      value: e.value,
      currency: e.currency,
      occurredAt,
      source: "api",
      externalId: e.externalId!,
      auraRef: e.auraRef,
      utm: e.utm,
      note,
      pageId,
      signed: opts.signed,
    });
    out.push({ index, status: r.duplicate ? "duplicate" : "created", id: r.id });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Shared HTTP handler for /api/v1/conversions and /api/v1/events       */
/* ------------------------------------------------------------------ */

export async function handleEventsRequest(
  req: Request,
  opts: { scope: ApiScope; endpoint: string; batch: boolean; maxBody: number },
): Promise<Response> {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!m) return json({ error: "Missing bearer token." }, 401, { "www-authenticate": "Bearer" });
  const db = await getSystemDb();
  const token = m[1]!;
  const key = await authenticateApiKey(db, token, opts.scope);
  if (!key) {
    return (await isActiveApiKey(db, token))
      ? json({ error: `This key does not have the ${opts.scope} scope.` }, 403)
      : json({ error: "Invalid or revoked API key." }, 401, { "www-authenticate": "Bearer" });
  }
  if (!(await rateLimit(db, `api:${opts.endpoint}:${key.keyId}`, 120, 60))) {
    return json({ error: "Rate limit exceeded. Try again in a minute." }, 429, { "retry-after": "60" });
  }
  const limitMsg = `Body too large (${opts.maxBody / 1024} KB limit).`;
  if (Number(req.headers.get("content-length") ?? 0) > opts.maxBody) return json({ error: limitMsg }, 413);
  const text = await req.text();
  if (Buffer.byteLength(text) > opts.maxBody) return json({ error: limitMsg }, 413);

  let signed = false;
  if (key.signingSecret) {
    const check = verifySignature(key.signingSecret, req.headers.get("x-aura-signature"), text);
    if (!check.ok) return json({ error: `Signature rejected (${check.reason}). This key requires a valid X-Aura-Signature header.` }, 401);
    signed = true;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return json({ error: "Body must be valid JSON." }, 422);
  }
  const schema = opts.endpoint === "conversions" ? strictEventSchema : eventSchema;
  const isBatch = opts.batch && !!raw && typeof raw === "object" && Array.isArray((raw as { events?: unknown }).events);
  if (isBatch) {
    const list = (raw as { events: unknown[] }).events;
    if (list.length === 0 || list.length > MAX_BATCH) return json({ error: `events must contain 1 to ${MAX_BATCH} items.` }, 422);
    const parsed = z.array(schema).safeParse(list);
    if (!parsed.success) {
      return json({ error: "Validation failed.", issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 422);
    }
    const results = await ingestEvents(db, key.organizationId, parsed.data, { signed });
    const count = (s: string) => results.filter((r) => r.status === s).length;
    return json({ signed, created: count("created"), duplicates: count("duplicate"), visits: count("visit"), errors: count("error"), results }, 200);
  }

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return json({ error: "Validation failed.", issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 422);
  }
  const [r] = await ingestEvents(db, key.organizationId, [parsed.data], { signed });
  if (r!.status === "error") return json({ error: r!.error }, r!.code);
  if (r!.status === "visit") return json({ visit: true }, 202);
  if (r!.status === "duplicate") return json({ duplicate: true, id: r!.id }, 200);
  return json({ duplicate: false, id: r!.id }, 201);
}
