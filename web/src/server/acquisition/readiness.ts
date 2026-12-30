import { resolveTxt } from "node:dns/promises";
import { and, desc, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { connectors, type Organization } from "@/db/schema";
import { channelConnector, connectorProductId } from "../connectors/registry";
import { isPublicBase, publicBase } from "../agents/util";
import { OUTREACH_CHECKLIST, dailyLimitOf, settingsOf } from "./settings";

export type ReadinessCheck = {
  key: string;
  label: string;
  ok: boolean;
  /** The record or value found. */
  detail: string;
  /** What to do when it fails. */
  fix: string;
  /** Optional checks never block sending. */
  required: boolean;
};

export type Readiness = { ready: boolean; checks: ReadinessCheck[]; senderDomain: string; blockers: string[] };

// Common provider selectors: Google Workspace, Microsoft 365 (selector1/2), Mailchimp (k1), Zoho Mail (zmail), generic ones.
export const DKIM_SELECTORS = ["google", "default", "selector1", "selector2", "k1", "s1", "mail", "zmail", "zoho"];

async function txt(name: string): Promise<string[] | null> {
  try {
    const timeout = new Promise<never>((_, rej) => setTimeout(() => rej(new Error("DNS timeout")), 4000).unref?.());
    const rows = await Promise.race([resolveTxt(name), timeout]);
    return rows.map((r) => r.join(""));
  } catch {
    return null;
  }
}

export async function checkSpf(domain: string): Promise<{ ok: boolean; record: string }> {
  const rec = (await txt(domain))?.find((r) => /^v=spf1\b/i.test(r.trim()));
  return { ok: !!rec, record: rec ?? "" };
}

export async function checkDmarc(domain: string): Promise<{ ok: boolean; record: string }> {
  const rec = (await txt(`_dmarc.${domain}`))?.find((r) => /^v=DMARC1/i.test(r.trim()) && /;\s*p=|^v=DMARC1\s*;?\s*p=/i.test(r));
  return { ok: !!rec, record: rec ?? "" };
}

export async function checkDkim(domain: string, selector?: string): Promise<{ ok: boolean; record: string; selector: string }> {
  const selectors = selector ? [selector] : DKIM_SELECTORS;
  for (const sel of selectors) {
    const rec = (await txt(`${sel}._domainkey.${domain}`))?.find((r) => /v=DKIM1|p=/i.test(r));
    if (rec) return { ok: true, record: rec, selector: sel };
  }
  return { ok: false, record: "", selector: selector ?? "" };
}

const short = (s: string) => (s.length > 120 ? `${s.slice(0, 117)}...` : s);

/**
 * Whether live outreach may run. Everything must pass: the owner's identity, postal address and legal
 * confirmations, an operational SMTP connector, a public AURA_PUBLIC_URL, and SPF/DKIM/DMARC for the sending domain (checked live).
 */
export async function computeReadiness(db: Db, org: Pick<Organization, "id" | "outreach">, productId?: number | null): Promise<Readiness> {
  const s = settingsOf(org);
  const checks: ReadinessCheck[] = [];
  const add = (key: string, label: string, ok: boolean, detail: string, fix: string, required = true) => checks.push({ key, label, ok, detail, fix, required });

  // Each product can have its own mailbox (Settings > Connections, "Used for"), so its emails show its own domain.
  const smtp = await channelConnector(db, org.id, "email", productId);
  const ownSender = !!smtp && connectorProductId(smtp) !== null;
  const senderName = (ownSender ? String(smtp.config.fromName ?? "").trim() : "") || s.senderName?.trim() || "";
  add("sender_name", "Sender name", !!senderName, senderName || "not set", "Enter the name recipients will see (your name or company), or a From name on the product's mailbox.");
  add("postal_address", "Physical postal address", (s.postalAddress ?? "").trim().length >= 10, s.postalAddress?.trim() || "not set", "Add your physical postal address. CAN-SPAM requires it in every commercial email.");
  const confirmed = new Set(s.checklist ?? []);
  const missing = OUTREACH_CHECKLIST.filter((c) => !confirmed.has(c.key));
  add(
    "owner_confirmation",
    "Owner legal checklist",
    !!s.confirmedAt && missing.length === 0,
    s.confirmedAt ? `Confirmed ${s.confirmedAt.slice(0, 10)}${missing.length ? `; missing ${missing.length} item(s)` : ""}` : "not confirmed",
    "The owner must tick every item of the checklist and save the settings.",
  );
  add("enabled", "Outreach switched on", s.enabled === true, s.enabled ? "on" : "off", "Switch outreach on in the settings (owner only) once everything else passes.");
  add("not_paused", "Not auto-paused", !s.pausedAt, s.pausedAt ? `Paused ${s.pausedAt.slice(0, 10)}: ${s.pausedReason ?? ""}` : "running", "Review the bounce rate and your list quality, then save the settings again to resume.");
  const limit = dailyLimitOf(s);
  add("daily_limit", "Daily limit", true, `${limit} per day`, "", true);

  add(
    "smtp",
    ownSender ? "Product mailbox (SMTP)" : "Operational SMTP connector",
    !!smtp,
    smtp ? `${smtp.name} (${String(smtp.config.fromAddress ?? "no sender address")})` : "none operational",
    "Connect an SMTP mailbox in Settings > Connections (choose the product under “Used for” to send from its own domain) and run its health check.",
  );
  add("public_url", "Public AURA_PUBLIC_URL", isPublicBase(), publicBase(), "Set AURA_PUBLIC_URL to the public https address of AURA so unsubscribe links work for recipients.");

  const from = String(smtp?.config.fromAddress ?? "");
  const domain = from.includes("@") ? from.split("@")[1]!.toLowerCase() : "";
  if (!domain) {
    for (const [k, l] of [["spf", "SPF record"], ["dkim", "DKIM record"], ["dmarc", "DMARC record"]] as const) {
      add(k, l, false, "no sending domain", "Set a sender address (fromAddress) on the SMTP connector.");
    }
  } else {
    const selector = String(smtp?.config.dkimSelector ?? "").trim() || s.dkimSelector?.trim() || undefined;
    const [spf, dkim, dmarc] = await Promise.all([checkSpf(domain), checkDkim(domain, selector), checkDmarc(domain)]);
    add("spf", `SPF record (${domain})`, spf.ok, spf.record ? short(spf.record) : "no v=spf1 TXT record", `Publish a TXT record on ${domain} starting with "v=spf1" that authorises your mail server.`);
    add(
      "dkim",
      `DKIM record (${domain})`,
      dkim.ok,
      dkim.ok ? `${dkim.selector}._domainkey: ${short(dkim.record)}` : `none found for ${selector ?? DKIM_SELECTORS.join(", ")}`,
      "Enable DKIM signing at your mail provider and publish its key. If your selector is unusual, enter it in the settings.",
    );
    add("dmarc", `DMARC record (${domain})`, dmarc.ok, dmarc.record ? short(dmarc.record) : `no DMARC TXT record at _dmarc.${domain}`, `Publish a TXT record at _dmarc.${domain}, for example "v=DMARC1; p=none; rua=mailto:you@${domain}".`);
  }

  const [imap] = await db
    .select({ id: connectors.id, status: connectors.status })
    .from(connectors)
    .where(and(eq(connectors.organizationId, org.id), eq(connectors.kind, "imap")))
    .orderBy(desc(connectors.id))
    .limit(1);
  add("imap", "Inbox connector (IMAP)", imap?.status === "operational", imap ? `status ${imap.status}` : "none", "Connect an IMAP mailbox so replies, bounces and opt-out requests are read. Strongly recommended.", false);

  const blockers = checks.filter((c) => c.required && !c.ok).map((c) => `${c.label}: ${c.fix}`);
  return { ready: blockers.length === 0, checks, senderDomain: domain, blockers };
}
