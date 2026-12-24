import { and, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { connectors, type Channel, type Connector } from "@/db/schema";
import { decryptSecret } from "@/server/crypto";
import { audit } from "@/server/audit";
import { createMastodonConnector } from "./mastodon";
import { createSmtpConnector } from "./email";
import type { HealthResult, PublishingConnector } from "./types";

export type LoadedConnector = {
  row: Connector;
  publishing?: PublishingConnector;
  smtp?: ReturnType<typeof createSmtpConnector>;
};

function readSecrets(row: Connector): Record<string, string> {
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
  if (row.kind === "mastodon") {
    if (!cfg.instanceUrl || !secrets.accessToken) return { row };
    return { row, publishing: createMastodonConnector({ instanceUrl: String(cfg.instanceUrl), accessToken: secrets.accessToken }) };
  }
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
  return { row };
}

export async function checkConnector(db: Db, organizationId: number, connectorId: number): Promise<HealthResult> {
  const loaded = await loadConnector(db, organizationId, connectorId);
  if (!loaded) return { ok: false, status: "error", error: "Connector not found." };
  let result: HealthResult;
  try {
    if (loaded.publishing) result = await loaded.publishing.check();
    else if (loaded.smtp) result = await loaded.smtp.check();
    else result = { ok: false, status: "not_configured", error: "Connector is not fully configured." };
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

export async function channelConnector(db: Db, organizationId: number, channel: Channel): Promise<Connector | null> {
  const kind = channel === "mastodon" ? "mastodon" : channel === "email" ? "smtp" : null;
  if (!kind) return null;
  const [row] = await db
    .select()
    .from(connectors)
    .where(and(eq(connectors.organizationId, organizationId), eq(connectors.kind, kind), eq(connectors.status, "operational")))
    .orderBy(connectors.id)
    .limit(1);
  return row ?? null;
}

export type CatalogEntry = { channel: Channel | "youtube"; label: string; support: "supported" | "manual"; note: string };

export const CONNECTOR_CATALOG: CatalogEntry[] = [
  { channel: "mastodon", label: "Mastodon", support: "supported", note: "Supported — connect with an access token" },
  { channel: "email", label: "Email (SMTP)", support: "supported", note: "Supported — connect an SMTP server" },
  { channel: "x", label: "X", support: "manual", note: "Manual publishing — X's API is pay-per-use (about $0.015 per post), not enabled" },
  { channel: "linkedin", label: "LinkedIn", support: "manual", note: "Manual publishing — needs LinkedIn app approval for a registered organisation" },
  { channel: "facebook", label: "Facebook", support: "manual", note: "Manual publishing — needs a Meta app with page permissions (not built yet)" },
  { channel: "instagram", label: "Instagram", support: "manual", note: "Manual publishing — needs a Meta app with page permissions (not built yet)" },
  { channel: "youtube", label: "YouTube", support: "manual", note: "Manual publishing — video uploads not supported" },
  { channel: "blog", label: "Blog", support: "manual", note: "Manual publishing — copy to your website" },
];
