import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db";
import { CONVERSION_KINDS, products } from "@/db/schema";
import { isActiveApiKey, verifyApiKey } from "@/server/api-keys";
import { rateLimit } from "@/server/rate-limit";
import { recordConversion } from "@/server/revenue/record";

export const dynamic = "force-dynamic";

const MAX_BODY = 16 * 1024;
const DAY = 86_400_000;

const body = z.object({
  product: z.union([z.string().trim().min(1).max(100), z.number().int().positive()]),
  kind: z.enum(CONVERSION_KINDS),
  value: z.number().finite().min(0).max(1e12).optional(),
  currency: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{3}$/, "currency must be a 3-letter ISO 4217 code")
    .default("USD"),
  occurredAt: z.iso.datetime({ offset: true }).optional(),
  externalId: z.string().trim().min(1).max(200),
  auraRef: z.string().trim().max(32).optional(),
  utm: z
    .object({
      source: z.string().max(120).optional(),
      medium: z.string().max(120).optional(),
      campaign: z.string().max(120).optional(),
      content: z.string().max(120).optional(),
    })
    .optional(),
  note: z.string().max(500).optional(),
});

const json = (data: unknown, status: number, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });

export async function POST(req: Request): Promise<Response> {
  const auth = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(\S+)$/i.exec(auth);
  if (!m) return json({ error: "Missing bearer token." }, 401, { "www-authenticate": "Bearer" });
  const db = await getDb();
  const token = m[1]!;
  // A valid key without the scope is a 403; an unknown or revoked key is a 401.
  const key = await verifyApiKey(db, token, "conversions:write");
  if (!key) {
    const anyScope = await isActiveApiKey(db, token);
    return anyScope
      ? json({ error: "This key does not have the conversions:write scope." }, 403)
      : json({ error: "Invalid or revoked API key." }, 401, { "www-authenticate": "Bearer" });
  }

  if (!(await rateLimit(db, `api:conversions:${key.keyId}`, 120, 60))) {
    return json({ error: "Rate limit exceeded. Try again in a minute." }, 429, { "retry-after": "60" });
  }

  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY) return json({ error: "Body too large (16 KB limit)." }, 413);
  const text = await req.text();
  if (text.length > MAX_BODY) return json({ error: "Body too large (16 KB limit)." }, 413);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return json({ error: "Body must be valid JSON." }, 422);
  }
  const parsed = body.safeParse(raw);
  if (!parsed.success) {
    return json({ error: "Validation failed.", issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 422);
  }
  const d = parsed.data;

  let occurredAt: Date | undefined;
  if (d.occurredAt) {
    occurredAt = new Date(d.occurredAt);
    const now = Date.now();
    if (occurredAt.getTime() > now + 5 * 60_000) return json({ error: "occurredAt is in the future." }, 422);
    if (occurredAt.getTime() < now - 400 * DAY) return json({ error: "occurredAt is older than 400 days." }, 422);
  }

  const byId = typeof d.product === "number" || /^\d+$/.test(String(d.product));
  const [product] = await db
    .select({ id: products.id })
    .from(products)
    .where(
      and(
        eq(products.organizationId, key.organizationId),
        byId ? eq(products.id, Number(d.product)) : eq(products.slug, String(d.product)),
      ),
    );
  if (!product) return json({ error: "Product not found." }, 404);

  const result = await recordConversion(db, {
    organizationId: key.organizationId,
    productId: product.id,
    kind: d.kind,
    value: d.value,
    currency: d.currency,
    occurredAt,
    source: "api",
    externalId: d.externalId,
    auraRef: d.auraRef,
    utm: d.utm,
    note: d.note,
  });
  if (result.duplicate) return json({ duplicate: true, id: result.id }, 200);
  return json({ duplicate: false, id: result.id }, 201);
}
