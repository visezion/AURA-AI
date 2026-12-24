import { getSystemDb } from "@/db";
import { authenticateApiKey } from "@/server/api-keys";
import { rateLimit } from "@/server/rate-limit";
import { countVisit, findProduct } from "@/server/revenue/ingest";

export const dynamic = "force-dynamic";

const MAX_BODY = 2 * 1024;
const BOT = /bot|crawl|spider|slurp|headless|phantom|lighthouse|preview|monitor|curl|wget|python|httpclient|axios|node-fetch|go-http/i;

const hostOf = (u: string): string => {
  try {
    return new URL(u.includes("://") ? u : `https://${u}`).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
};

const cors = (origin: string | null): Record<string, string> =>
  origin ? { "access-control-allow-origin": origin, vary: "origin" } : { vary: "origin" };

/** Headers carry no cookies: nothing here ever sets one. */
const reply = (status: number, origin: string | null = null, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "cache-control": "no-store", ...(body === undefined ? {} : { "content-type": "application/json" }), ...cors(origin) },
  });

export async function OPTIONS(req: Request): Promise<Response> {
  const origin = req.headers.get("origin");
  return new Response(null, {
    status: 204,
    headers: {
      ...cors(origin),
      "access-control-allow-methods": "POST, OPTIONS",
      "access-control-allow-headers": "content-type, authorization",
      "access-control-max-age": "600",
    },
  });
}

/**
 * Visit beacon for the browser snippet. Authenticated by a publishable key (scope events:visit only), which can only
 * count a visit for a product of its own organisation. Stores one aggregated counter per day/path/source: no cookie,
 * no IP address, no user agent and no visitor identifier is read into storage.
 */
export async function POST(req: Request): Promise<Response> {
  const origin = req.headers.get("origin");
  const text = await req.text();
  if (Buffer.byteLength(text) > MAX_BODY) return reply(413, origin, { error: "Body too large." });
  let b: Record<string, unknown>;
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("shape");
    b = parsed as Record<string, unknown>;
  } catch {
    return reply(422, origin, { error: "Body must be a JSON object." });
  }
  const str = (v: unknown, n = 120) => (typeof v === "string" ? v.trim().slice(0, n) : "");
  const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  const token = bearer ?? str(b.k, 200);
  const db = await getSystemDb();
  const key = token ? await authenticateApiKey(db, token, "events:visit") : null;
  if (!key) return reply(401, origin, { error: "Invalid or revoked publishable key." });
  if (!(await rateLimit(db, `api:collect:${key.keyId}`, 600, 60))) return reply(429, origin, { error: "Rate limit exceeded." });

  const productRef = str(b.p, 100);
  if (!productRef) return reply(422, origin, { error: "Missing product." });
  const product = await findProduct(db, key.organizationId, productRef);
  if (!product) return reply(404, origin, { error: "Product not found." });

  // The page must be served from the product's own site when the product has a URL.
  const siteHost = product.url ? hostOf(product.url) : "";
  if (siteHost) {
    const oh = origin && origin !== "null" ? hostOf(origin) : "";
    if (!oh || oh !== siteHost) return reply(403, null, { error: "Origin does not match the product website." });
  }

  // Crawlers and previews are not visitors.
  if (BOT.test(req.headers.get("user-agent") ?? "")) return reply(204, origin);

  const ref = hostOf(str(b.r, 200));
  let source = str(b.s);
  let medium = str(b.m);
  if (!source && ref && ref !== siteHost) {
    source = ref;
    medium = medium || "referral";
  }
  await countVisit(db, { organizationId: key.organizationId, productId: product.id, path: str(b.u, 300) || "/", source, medium, campaign: str(b.c) });
  return reply(204, origin);
}
