import { and, asc, eq, inArray, ne } from "drizzle-orm";
import type { Db } from "@/db";
import { connectors, type Channel, type Connector, type ConnectorKind } from "@/db/schema";
import { decryptSecret, encryptSecret } from "@/server/crypto";
import { audit } from "@/server/audit";
import { CONNECTOR_SPECS } from "@/lib/connector-specs";
import { createMastodonConnector } from "./mastodon";
import { createSmtpConnector } from "./email";
import { createBlueskyConnector } from "./bluesky";
import { createLinkedInConnector } from "./linkedin";
import { createFacebookConnector } from "./facebook";
import { createXConnector } from "./x";
import { createTikTokConnector } from "./tiktok";
import { createDevtoConnector } from "./devto";
import { createWordPressConnector } from "./wordpress";
import { createGithubConnector, type GithubConnector } from "./github";
import { createInstagramConnector } from "./instagram";
import { createThreadsConnector } from "./threads";
import { createYouTubeConnector } from "./youtube";
import { createPinterestConnector } from "./pinterest";
import { createTelegramConnector } from "./telegram";
import { createHashnodeConnector } from "./hashnode";
import { createRedditConnector } from "./reddit";
import { createGoogleBusinessConnector } from "./google-business";
import { createWebhookConnector, type WebhookConnector } from "./webhook";
import { createSearchConsoleConnector, type SearchConsoleConnector } from "./search-console";
import type { HealthResult, PersistSecrets, PublishingConnector } from "./types";

export type LoadedConnector = {
  row: Connector;
  publishing?: PublishingConnector;
  smtp?: ReturnType<typeof createSmtpConnector>;
  /** Website publishing and search-performance clients. */
  github?: GithubConnector;
  webhook?: WebhookConnector;
  searchConsole?: SearchConsoleConnector;
};

type Settings = { config: Record<string, unknown>; secrets: Record<string, string>; persist: PersistSecrets };
const s = (v: unknown) => (typeof v === "string" ? v : v == null ? "" : String(v));

/** Builds the publishing client for a connector row, or nothing when it is not fully configured. */
const FACTORIES: Partial<Record<ConnectorKind, (x: Settings) => PublishingConnector | undefined>> = {
  mastodon: ({ config, secrets }) =>
    config.instanceUrl && secrets.accessToken ? createMastodonConnector({ instanceUrl: s(config.instanceUrl), accessToken: secrets.accessToken }) : undefined,
  bluesky: ({ config, secrets }) =>
    config.handle && secrets.appPassword
      ? createBlueskyConnector({ service: s(config.service) || "https://bsky.social", handle: s(config.handle), appPassword: secrets.appPassword })
      : undefined,
  linkedin: ({ config, secrets }) =>
    secrets.accessToken ? createLinkedInConnector({ accessToken: secrets.accessToken, expiresAt: s(config.expiresAt) || undefined }) : undefined,
  facebook: ({ config, secrets }) =>
    config.pageId && secrets.pageToken ? createFacebookConnector({ pageId: s(config.pageId), pageToken: secrets.pageToken }) : undefined,
  x: ({ config, secrets, persist }) =>
    secrets.accessToken && secrets.clientSecret
      ? createXConnector({
          secrets: {
            clientId: s(config.clientId),
            clientSecret: secrets.clientSecret,
            accessToken: secrets.accessToken,
            refreshToken: secrets.refreshToken,
            expiresAt: secrets.expiresAt,
          },
          username: s(config.username) || undefined,
          includeLinks: config.includeLinks === true,
          persist,
        })
      : undefined,
  tiktok: ({ config, secrets, persist }) =>
    secrets.accessToken && secrets.clientSecret && config.clientId
      ? createTikTokConnector({
          clientKey: s(config.clientId),
          secrets: { clientSecret: secrets.clientSecret, accessToken: secrets.accessToken, refreshToken: secrets.refreshToken, expiresAt: secrets.expiresAt, refreshExpiresAt: secrets.refreshExpiresAt },
          mode: config.postingMode === "direct" ? "direct" : "inbox",
          audited: config.audited === true,
          persist,
        })
      : undefined,
  devto: ({ config, secrets }) =>
    secrets.apiKey ? createDevtoConnector({ apiKey: secrets.apiKey, tags: s(config.tags), canonicalBase: s(config.canonicalBase) }) : undefined,
  wordpress: ({ config, secrets }) =>
    config.siteUrl && config.username && secrets.appPassword
      ? createWordPressConnector({ siteUrl: s(config.siteUrl), username: s(config.username), appPassword: secrets.appPassword })
      : undefined,
  instagram: ({ config, secrets, persist }) =>
    config.via === "facebook"
      ? secrets.pageToken && config.igUserId
        ? createInstagramConnector({ accessToken: secrets.pageToken, via: "facebook", igUserId: s(config.igUserId) })
        : undefined
      : secrets.accessToken
        ? createInstagramConnector({ accessToken: secrets.accessToken, refreshedAt: secrets.refreshedAt, persist })
        : undefined,
  threads: ({ secrets, persist }) => (secrets.accessToken ? createThreadsConnector({ accessToken: secrets.accessToken, refreshedAt: secrets.refreshedAt, persist }) : undefined),
  youtube: ({ config, secrets, persist }) =>
    config.clientId && secrets.clientSecret && secrets.refreshToken
      ? createYouTubeConnector({
          clientId: s(config.clientId),
          clientSecret: secrets.clientSecret,
          refreshToken: secrets.refreshToken,
          accessToken: secrets.accessToken,
          expiresAt: secrets.expiresAt,
          privacy: config.privacy === "unlisted" ? "unlisted" : "public",
          categoryId: s(config.categoryId) || undefined,
          persist,
        })
      : undefined,
  pinterest: ({ config, secrets, persist }) =>
    secrets.accessToken && config.boardId
      ? createPinterestConnector({
          accessToken: secrets.accessToken,
          boardId: s(config.boardId),
          refreshToken: secrets.refreshToken || undefined,
          clientId: s(config.clientId) || undefined,
          clientSecret: secrets.clientSecret || undefined,
          expiresAt: secrets.expiresAt,
          persist,
        })
      : undefined,
  telegram: ({ config, secrets }) => (secrets.botToken && config.chatId ? createTelegramConnector({ botToken: secrets.botToken, chatId: s(config.chatId) }) : undefined),
  hashnode: ({ config, secrets }) => (secrets.token && config.host ? createHashnodeConnector({ token: secrets.token, host: s(config.host), tags: s(config.tags) }) : undefined),
  reddit: ({ config, secrets }) =>
    config.clientId && secrets.clientSecret && config.username && secrets.password && config.subreddit
      ? createRedditConnector({ clientId: s(config.clientId), clientSecret: secrets.clientSecret, username: s(config.username), password: secrets.password, subreddit: s(config.subreddit) })
      : undefined,
  google_business: ({ config, secrets, persist }) =>
    config.clientId && secrets.clientSecret && secrets.refreshToken && config.accountId && config.locationId
      ? createGoogleBusinessConnector({
          clientId: s(config.clientId),
          clientSecret: secrets.clientSecret,
          refreshToken: secrets.refreshToken,
          accessToken: secrets.accessToken,
          expiresAt: secrets.expiresAt,
          accountId: s(config.accountId),
          locationId: s(config.locationId),
          language: s(config.language) || undefined,
          persist,
        })
      : undefined,
};

/** Which connector kinds can publish to each channel (first operational one wins). */
export const CHANNEL_KINDS: Record<Channel, ConnectorKind[]> = {
  mastodon: ["mastodon"],
  bluesky: ["bluesky"],
  linkedin: ["linkedin"],
  facebook: ["facebook"],
  x: ["x"],
  tiktok: ["tiktok"],
  blog: ["devto", "hashnode", "wordpress"],
  email: ["smtp"],
  instagram: ["instagram"],
  threads: ["threads"],
  youtube: ["youtube"],
  pinterest: ["pinterest"],
  telegram: ["telegram"],
  reddit: ["reddit"],
  google_business: ["google_business"],
};

/** Channels that AURA can publish to by itself once a connector is operational. */
export const API_CHANNELS: Channel[] = (Object.keys(CHANNEL_KINDS) as Channel[]).filter((c) => c !== "email" && CHANNEL_KINDS[c].length > 0);

export function readSecrets(row: Connector): Record<string, string> {
  if (!row.encryptedSecret) return {};
  try {
    const parsed: unknown = JSON.parse(decryptSecret(row.encryptedSecret));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export async function loadConnector(db: Db, organizationId: number, connectorId: number): Promise<LoadedConnector | null> {
  const [row] = await db
    .select()
    .from(connectors)
    .where(and(eq(connectors.id, connectorId), eq(connectors.organizationId, organizationId)))
    .limit(1);
  if (!row) return null;
  const secrets = readSecrets(row);
  const cfg = row.config;
  if (row.kind === "smtp") {
    if (!cfg.host) return { row };
    return {
      row,
      smtp: createSmtpConnector({
        host: String(cfg.host),
        port: Number(cfg.port ?? 587),
        secure: cfg.secure === true || cfg.secure === "true",
        user: secrets.user ?? String(cfg.user ?? ""),
        pass: secrets.pass ?? "",
        fromAddress: String(cfg.fromAddress ?? ""),
        fromName: String(cfg.fromName ?? ""),
      }),
    };
  }
  const persist: PersistSecrets = async (next) => {
    await db
      .update(connectors)
      .set({ encryptedSecret: encryptSecret(JSON.stringify({ ...secrets, ...next })) })
      .where(and(eq(connectors.id, row.id), eq(connectors.organizationId, organizationId)));
  };
  // Kinds that have their own client instead of a social-publishing one. Bad settings leave the row unconfigured, never throw.
  try {
    if (row.kind === "github") {
      if (!cfg.repo || !secrets.token) return { row };
      return { row, github: createGithubConnector({ token: secrets.token, repo: s(cfg.repo), branch: s(cfg.branch), pathPrefix: s(cfg.pathPrefix) }) };
    }
    if (row.kind === "webhook") {
      if (!cfg.url || !secrets.secret) return { row };
      return { row, webhook: createWebhookConnector({ url: s(cfg.url), secret: secrets.secret }) };
    }
    if (row.kind === "search_console") {
      if (!cfg.siteUrl || !cfg.clientId || !secrets.clientSecret || !(secrets.accessToken || secrets.refreshToken)) return { row };
      return {
        row,
        searchConsole: createSearchConsoleConnector({
          clientId: s(cfg.clientId),
          clientSecret: secrets.clientSecret,
          accessToken: secrets.accessToken,
          refreshToken: secrets.refreshToken,
          expiresAt: secrets.expiresAt,
          siteUrl: s(cfg.siteUrl),
          persist,
        }),
      };
    }
  } catch {
    return { row };
  }
  const factory = FACTORIES[row.kind];
  if (!factory) return { row };
  try {
    return { row, publishing: factory({ config: cfg, secrets, persist }) };
  } catch {
    return { row };
  }
}

export async function checkConnector(db: Db, organizationId: number, connectorId: number): Promise<HealthResult> {
  const loaded = await loadConnector(db, organizationId, connectorId);
  if (!loaded) return { ok: false, status: "error", error: "Connector not found." };
  let result: HealthResult;
  try {
    if (loaded.publishing) result = await loaded.publishing.check();
    else if (loaded.smtp) result = await loaded.smtp.check();
    else if (loaded.github) result = await loaded.github.check();
    else if (loaded.webhook) result = await loaded.webhook.check();
    else if (loaded.searchConsole) result = await loaded.searchConsole.check();
    else if (loaded.row.kind === "imap") {
      // The IMAP client lives in the inbox sync, which tests the login when it runs.
      const c = loaded.row.config;
      result =
        c.host && readSecrets(loaded.row).password
          ? { ok: true, status: "operational", accountLabel: `${s(c.user)}@${s(c.host)} (configured; tested by the inbox sync)` }
          : { ok: false, status: "not_configured", error: "Enter the server, user name and password." };
    } else result = { ok: false, status: "not_configured", error: "Connector is not fully configured." };
  } catch (err) {
    result = { ok: false, status: "error", error: err instanceof Error ? err.message : "Check failed" };
  }
  await db
    .update(connectors)
    .set({
      status: result.status,
      accountLabel: result.accountLabel ?? loaded.row.accountLabel,
      lastCheckAt: new Date(),
      lastError: result.ok ? null : (result.error ?? "Unknown error"),
    })
    .where(and(eq(connectors.id, connectorId), eq(connectors.organizationId, organizationId)));
  await audit(db, organizationId, { type: "system", id: "connector-check" }, "connector.checked", `connector:${connectorId}`, {
    kind: loaded.row.kind,
    status: result.status,
  });
  return result;
}

/**
 * A service refused the saved credentials while Aura was posting: mark the connection as needing a reconnect, so
 * the planners stop writing posts it cannot send and the Connections page says what to do. Only a check or a
 * reconnect sets it back to operational.
 */
export async function markCredentialsRejected(db: Db, organizationId: number, connectorId: number, message: string): Promise<void> {
  const changed = await db
    .update(connectors)
    .set({ status: "restricted", lastError: message.slice(0, 1000), lastCheckAt: new Date() })
    .where(and(eq(connectors.id, connectorId), eq(connectors.organizationId, organizationId), eq(connectors.status, "operational")))
    .returning({ id: connectors.id, kind: connectors.kind });
  if (changed.length > 0) {
    await audit(db, organizationId, { type: "system", id: "publisher" }, "connector.credentials_rejected", `connector:${connectorId}`, { kind: changed[0].kind });
  }
}

/** The product a connection belongs to (config.productId), or null when it is shared by every product. */
export function connectorProductId(row: Pick<Connector, "config">): number | null {
  const n = Number(row.config.productId);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * The account a product uses on a channel: its own connection first (for example MailBridge's own mailbox, so its
 * emails show its own domain), else a shared one. Another product's account is never used. Without a product,
 * only shared connections qualify.
 */
export function usableByProduct(row: Pick<Connector, "config">, productId: number): boolean {
  const owner = connectorProductId(row);
  return owner === null || owner === productId;
}

export async function channelConnector(db: Db, organizationId: number, channel: Channel, productId?: number | null): Promise<Connector | null> {
  const kinds = CHANNEL_KINDS[channel] ?? [];
  if (kinds.length === 0) return null;
  const rows = await db
    .select()
    .from(connectors)
    .where(and(eq(connectors.organizationId, organizationId), inArray(connectors.kind, kinds), eq(connectors.status, "operational")))
    .orderBy(connectors.id);
  // The product's own account of any kind wins over a shared one; within each, the first listed kind (blogs: DEV,
  // then Hashnode, then WordPress), then the oldest connection.
  const ordered = kinds.flatMap((k) => rows.filter((r) => r.kind === k));
  const own = productId ? ordered.find((r) => connectorProductId(r) === productId) : undefined;
  return own ?? ordered.find((r) => connectorProductId(r) === null) ?? null;
}

export type CatalogEntry = { channel: Channel; label: string; support: "supported" | "manual"; note: string; kinds: ConnectorKind[] };

const supported = (channel: Channel, label: string): CatalogEntry => {
  const kinds = CHANNEL_KINDS[channel];
  const builtIn: Partial<Record<ConnectorKind, string>> = { mastodon: "with an access token", smtp: "an SMTP server" };
  const via = kinds.map((k) => CONNECTOR_SPECS[k]?.title ?? builtIn[k] ?? k).join(" or ");
  const cost = kinds.map((k) => CONNECTOR_SPECS[k]?.costNote).find(Boolean);
  return { channel, label, support: "supported", kinds, note: `Supported — connect ${via}${cost ? ` (${cost})` : ""}` };
};

export const CONNECTOR_CATALOG: CatalogEntry[] = [
  supported("mastodon", "Mastodon"),
  supported("bluesky", "Bluesky"),
  supported("linkedin", "LinkedIn"),
  supported("facebook", "Facebook"),
  supported("x", "X"),
  supported("tiktok", "TikTok"),
  supported("blog", "Blog"),
  supported("email", "Email (SMTP)"),
  supported("instagram", "Instagram"),
  supported("threads", "Threads"),
  supported("youtube", "YouTube Shorts"),
  supported("pinterest", "Pinterest"),
  supported("telegram", "Telegram channel"),
  supported("reddit", "Reddit (your own subreddit)"),
  supported("google_business", "Google Business Profile"),
];

/**
 * Reconnecting an account that is already connected (a new token with more permissions, say) updates that
 * connection instead of adding a second one, so its posts, numbers and comments stay attached to one row. Matches on
 * kind, the account the check reported and the product. Returns the id that remains.
 */
export async function mergeIntoExisting(db: Db, organizationId: number, newId: number): Promise<{ id: number; merged: boolean }> {
  const [fresh] = await db.select().from(connectors).where(and(eq(connectors.id, newId), eq(connectors.organizationId, organizationId)));
  if (!fresh || fresh.status !== "operational" || !fresh.accountLabel) return { id: newId, merged: false };
  const candidates = await db
    .select()
    .from(connectors)
    .where(and(eq(connectors.organizationId, organizationId), eq(connectors.kind, fresh.kind), eq(connectors.accountLabel, fresh.accountLabel), ne(connectors.id, newId)))
    .orderBy(asc(connectors.id));
  const old = candidates.find((c) => connectorProductId(c) === connectorProductId(fresh));
  if (!old) return { id: newId, merged: false };
  await db
    .update(connectors)
    .set({ name: fresh.name, config: fresh.config, encryptedSecret: fresh.encryptedSecret, status: fresh.status, lastCheckAt: fresh.lastCheckAt, lastError: fresh.lastError })
    .where(and(eq(connectors.id, old.id), eq(connectors.organizationId, organizationId)));
  await db.delete(connectors).where(and(eq(connectors.id, newId), eq(connectors.organizationId, organizationId)));
  await audit(db, organizationId, { type: "system", id: "connectors" }, "connector.credentials_replaced", `connector:${old.id}`, { kind: fresh.kind });
  return { id: old.id, merged: true };
}
