"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { CONNECTOR_SPECS, FORM_KINDS } from "@/lib/connector-specs";
import { exchangeForPageToken } from "@/server/connectors/facebook";
import { linkedInstagramAccount } from "@/server/connectors/instagram";
import { tiktokScopes } from "@/server/connectors/tiktok";
import { OAUTH_COOKIE, authorizeUrl, newPending, redirectUriFor, type OAuthKind } from "@/server/oauth";

type FormKind = (typeof FORM_KINDS)[number];
import { z } from "zod";
import { getDb } from "@/db";
import { connectors, products } from "@/db/schema";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";
import type { SessionContext } from "@/server/auth-core";
import { checkConnector, mergeIntoExisting } from "@/server/connectors/registry";
import { encryptSecret } from "@/server/crypto";

const who = (s: SessionContext) => ({ type: "user" as const, id: String(s.user.id) });
const refresh = () => revalidatePath("/settings/connections");
const str = (max: number) => z.string().trim().max(max);

export type ConnectState = { ok: boolean; message: string } | null;

/** The product chosen under "Used for", checked against the organisation; null = shared by every product. */
async function chosenProduct(orgId: number, formData: FormData): Promise<{ ok: true; product: { id: number; name: string } | null } | { ok: false; message: string }> {
  const raw = String(formData.get("productId") ?? "").trim();
  if (!raw) return { ok: true, product: null };
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) return { ok: false, message: "Choose a product from the list." };
  const db = await getDb();
  const [p] = await db.select({ id: products.id, name: products.name }).from(products).where(and(eq(products.id, id), eq(products.organizationId, orgId)));
  return p ? { ok: true, product: p } : { ok: false, message: "That product was not found." };
}

const forProduct = (name: string, p: { name: string } | null) => (p ? `${name} · ${p.name}` : name);

async function describe(orgId: number, id: number): Promise<ConnectState> {
  const db = await getDb();
  const result = await checkConnector(db, orgId, id);
  return result.ok
    ? { ok: true, message: `Operational${result.accountLabel ? ` as ${result.accountLabel}` : ""}.` }
    : { ok: false, message: `Saved, but the check failed: ${result.error ?? "unknown error"}` };
}

const mastodonSchema = z.object({
  instanceUrl: str(300).refine((v) => /^https:\/\/\S+$/i.test(v) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\S*$/i.test(v), "Enter the instance address, starting with https://"),
  accessToken: str(500).min(10, "Paste the access token from Mastodon"),
});

export async function connectMastodon(_prev: ConnectState, formData: FormData): Promise<ConnectState> {
  const s = await requireSession("admin");
  const parsed = mastodonSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "Check the form" };
  const { instanceUrl, accessToken } = parsed.data;
  const chosen = await chosenProduct(s.organization.id, formData);
  if (!chosen.ok) return chosen;
  const db = await getDb();
  const [row] = await db
    .insert(connectors)
    .values({
      organizationId: s.organization.id,
      kind: "mastodon",
      name: forProduct(`Mastodon (${new URL(instanceUrl).host})`, chosen.product),
      config: { instanceUrl: instanceUrl.replace(/\/+$/, ""), ...(chosen.product ? { productId: chosen.product.id } : {}) },
      encryptedSecret: encryptSecret(JSON.stringify({ accessToken })),
      status: "not_configured",
    })
    .returning({ id: connectors.id });
  await audit(db, s.organization.id, who(s), "connector.created", `connector:${row.id}`, { kind: "mastodon", instance: new URL(instanceUrl).host });
  const result = await describe(s.organization.id, row.id);
  refresh();
  return result;
}

const smtpSchema = z.object({
  host: str(200).min(1, "Enter the SMTP host"),
  port: z.coerce.number().int().min(1).max(65535),
  username: str(200),
  password: str(500),
  fromAddress: z.email("Enter a valid from address").max(254),
  fromName: str(120),
  dkimSelector: z
    .string()
    .trim()
    .max(63)
    .regex(/^[A-Za-z0-9._-]*$/, "The DKIM selector may only contain letters, digits, dots, dashes and underscores")
    .optional()
    .default(""),
});

export async function connectSmtp(_prev: ConnectState, formData: FormData): Promise<ConnectState> {
  const s = await requireSession("admin");
  const parsed = smtpSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "Check the form" };
  const d = parsed.data;
  const secure = formData.get("secure") === "on";
  const chosen = await chosenProduct(s.organization.id, formData);
  if (!chosen.ok) return chosen;
  const db = await getDb();
  const [row] = await db
    .insert(connectors)
    .values({
      organizationId: s.organization.id,
      kind: "smtp",
      name: forProduct(`SMTP (${d.fromAddress})`, chosen.product),
      config: {
        host: d.host,
        port: d.port,
        secure,
        fromAddress: d.fromAddress,
        fromName: d.fromName,
        ...(d.dkimSelector ? { dkimSelector: d.dkimSelector } : {}),
        ...(chosen.product ? { productId: chosen.product.id } : {}),
      },
      encryptedSecret: encryptSecret(JSON.stringify({ user: d.username, pass: d.password })),
      status: "not_configured",
    })
    .returning({ id: connectors.id });
  await audit(db, s.organization.id, who(s), "connector.created", `connector:${row.id}`, { kind: "smtp", host: d.host, productId: chosen.product?.id ?? null });
  const result = await describe(s.organization.id, row.id);
  refresh();
  return result;
}

/* ---------------- Spec-driven connectors (Bluesky, Facebook, DEV, WordPress, and the OAuth ones) ---------------- */

type Parsed = { config: Record<string, string | number | boolean>; secrets: Record<string, string>; transient: Record<string, string> };

function parseSpec(kind: FormKind, formData: FormData): { ok: true; value: Parsed } | { ok: false; message: string } {
  const spec = CONNECTOR_SPECS[kind]!;
  const out: Parsed = { config: {}, secrets: {}, transient: {} };
  for (const f of spec.fields) {
    if (f.type === "checkbox") {
      const on = formData.get(f.name) === "on";
      if (f.required && !on) return { ok: false, message: `Tick “${f.label}” to continue.` };
      out.config[f.name] = on;
      continue;
    }
    const raw = String(formData.get(f.name) ?? "").trim() || f.defaultValue || "";
    if (f.required && !raw) return { ok: false, message: `Enter ${f.label.toLowerCase()}.` };
    if (f.type === "select" && !f.options?.some((o) => o.value === raw)) return { ok: false, message: `Choose a value for ${f.label.toLowerCase()}.` };
    if (raw.length > (f.max ?? 500) && f.type !== "number") return { ok: false, message: `${f.label} is too long.` };
    if (f.type === "url" && raw && !/^https:\/\/[^\s]+$/i.test(raw)) return { ok: false, message: `${f.label} must start with https://` };
    if (f.type === "number") {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0 || n > 100_000) return { ok: false, message: `${f.label} must be a whole number.` };
      out.config[f.name] = n;
      continue;
    }
    if (f.transient) out.transient[f.name] = raw;
    else if (f.secret) out.secrets[f.name] = raw;
    else if (raw) out.config[f.name] = raw;
  }
  return { ok: true, value: out };
}

/** Origin the owner is using right now (OAuth providers send them back to the same address). */
async function currentOrigin(): Promise<string> {
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost:3000";
  const proto = h.get("x-forwarded-proto") ?? (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ? "http" : "https");
  return `${proto}://${host}`;
}

export async function connectSpec(kind: FormKind, _prev: ConnectState, formData: FormData): Promise<ConnectState> {
  const s = await requireSession("admin");
  if (!FORM_KINDS.includes(kind)) return { ok: false, message: "Unknown connection type." };
  const spec = CONNECTOR_SPECS[kind]!;
  const parsed = parseSpec(kind, formData);
  if (!parsed.ok) return parsed;
  const { config, secrets, transient } = parsed.value;
  const chosen = await chosenProduct(s.organization.id, formData);
  if (!chosen.ok) return chosen;
  if (chosen.product && kind !== "search_console") config.productId = chosen.product.id;
  const db = await getDb();
  let name = spec.title;

  if (kind === "facebook") {
    try {
      const page = await exchangeForPageToken({ appId: transient.appId!, appSecret: transient.appSecret || undefined, userToken: transient.userToken!, pageId: String(config.pageId ?? "") || undefined });
      config.pageId = page.pageId;
      config.pageName = page.pageName;
      secrets.pageToken = page.pageToken;
      name = `Facebook Page (${page.pageName})`;
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : "Facebook token exchange failed." };
    }
  } else if (kind === "instagram") {
    const viaPage = Boolean(transient.appId || transient.appSecret || transient.userToken);
    if (viaPage) {
      if (!transient.appId || !transient.appSecret || !transient.userToken) return { ok: false, message: "For the Facebook Page route fill in the App ID, App secret and user access token." };
      try {
        const page = await exchangeForPageToken({ appId: transient.appId, appSecret: transient.appSecret, userToken: transient.userToken, pageId: String(config.pageId ?? "") || undefined });
        const ig = await linkedInstagramAccount(page.pageId, page.pageToken);
        config.via = "facebook";
        config.pageId = page.pageId;
        config.pageName = page.pageName;
        config.igUserId = ig.igUserId;
        if (ig.username) config.username = ig.username;
        secrets.pageToken = page.pageToken;
        name = `Instagram (${ig.username ? `@${ig.username}` : page.pageName})`;
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : "Instagram setup through the Facebook Page failed." };
      }
    } else if (!secrets.accessToken) {
      return { ok: false, message: "Paste an Instagram access token (way A), or the App ID, App secret and user token (way B)." };
    } else delete config.pageId;
  } else if (kind === "bluesky") name = `Bluesky (@${String(config.handle).replace(/^@/, "")})`;
  else if (kind === "wordpress") name = `WordPress (${new URL(String(config.siteUrl)).host})`;
  else if (kind === "devto") name = "DEV (dev.to)";
  else if (kind === "telegram") name = `Telegram (${String(config.chatId)})`;
  else if (kind === "reddit") name = `Reddit (r/${String(config.subreddit).replace(/^\/?r\//i, "")})`;
  else if (kind === "hashnode") name = `Hashnode (${String(config.host)})`;
  else if (kind === "tiktok" && config.postingMode !== "direct") config.postingMode = "inbox";

  name = forProduct(name, kind === "search_console" ? null : chosen.product);
  const [row] = await db
    .insert(connectors)
    .values({ organizationId: s.organization.id, kind, name, config, encryptedSecret: encryptSecret(JSON.stringify(secrets)), status: "not_configured" })
    .returning({ id: connectors.id });
  await audit(db, s.organization.id, who(s), "connector.created", `connector:${row.id}`, { kind });

  if (spec.oauth) {
    await beginOAuth(kind as OAuthKind, row.id, s.organization.id, String(config.clientId), config);
  }
  const result = await describe(s.organization.id, row.id);
  if (result?.ok) {
    const merged = await mergeIntoExisting(db, s.organization.id, row.id);
    if (merged.merged) result.message = `${result.message} The existing connection was updated with the new credentials.`;
  }
  refresh();
  return result;
}

async function beginOAuth(kind: OAuthKind, connectorId: number, organizationId: number, clientId: string, config: Record<string, unknown> = {}): Promise<never> {
  const scopes = kind === "tiktok" ? tiktokScopes(config.postingMode === "direct" ? "direct" : "inbox") : undefined;
  const pending = newPending(kind, connectorId, organizationId, redirectUriFor(kind, await currentOrigin()), scopes);
  const store = await cookies();
  store.set(OAUTH_COOKIE, encryptSecret(JSON.stringify(pending)), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production" && process.env.AURA_INSECURE_COOKIES !== "true",
    path: "/api/oauth",
    maxAge: 600,
  });
  redirect(authorizeUrl(pending, clientId));
}

/** Sends the owner to LinkedIn/X again with the stored client details (tokens expire). */
export async function reconnectOAuth(id: number) {
  const s = await requireSession("admin");
  const db = await getDb();
  const [row] = await db.select().from(connectors).where(and(eq(connectors.id, id), eq(connectors.organizationId, s.organization.id)));
  if (!row || (row.kind !== "linkedin" && row.kind !== "x" && row.kind !== "tiktok" && row.kind !== "youtube" && row.kind !== "google_business")) return;
  await beginOAuth(row.kind, row.id, s.organization.id, String(row.config.clientId ?? ""), row.config);
}

export async function retestConnector(id: number) {
  const s = await requireSession("admin");
  const db = await getDb();
  await checkConnector(db, s.organization.id, id);
  refresh();
}

export async function deleteConnector(id: number) {
  const s = await requireSession("admin");
  const db = await getDb();
  await db.delete(connectors).where(and(eq(connectors.id, id), eq(connectors.organizationId, s.organization.id)));
  await audit(db, s.organization.id, who(s), "connector.deleted", `connector:${id}`);
  refresh();
}
