"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb } from "@/db";
import { connectors } from "@/db/schema";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";
import type { SessionContext } from "@/server/auth-core";
import { checkConnector } from "@/server/connectors/registry";
import { encryptSecret } from "@/server/crypto";

const who = (s: SessionContext) => ({ type: "user" as const, id: String(s.user.id) });
const refresh = () => revalidatePath("/settings/connections");
const str = (max: number) => z.string().trim().max(max);

export type ConnectState = { ok: boolean; message: string } | null;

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
  const db = await getDb();
  const [row] = await db
    .insert(connectors)
    .values({
      organizationId: s.organization.id,
      kind: "mastodon",
      name: `Mastodon (${new URL(instanceUrl).host})`,
      config: { instanceUrl: instanceUrl.replace(/\/+$/, "") },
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
});

export async function connectSmtp(_prev: ConnectState, formData: FormData): Promise<ConnectState> {
  const s = await requireSession("admin");
  const parsed = smtpSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "Check the form" };
  const d = parsed.data;
  const secure = formData.get("secure") === "on";
  const db = await getDb();
  const [row] = await db
    .insert(connectors)
    .values({
      organizationId: s.organization.id,
      kind: "smtp",
      name: `SMTP (${d.host})`,
      config: { host: d.host, port: d.port, secure, fromAddress: d.fromAddress, fromName: d.fromName },
      encryptedSecret: encryptSecret(JSON.stringify({ user: d.username, pass: d.password })),
      status: "not_configured",
    })
    .returning({ id: connectors.id });
  await audit(db, s.organization.id, who(s), "connector.created", `connector:${row.id}`, { kind: "smtp", host: d.host });
  const result = await describe(s.organization.id, row.id);
  refresh();
  return result;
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
