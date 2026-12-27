import crypto from "node:crypto";
import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, lte, or } from "drizzle-orm";
import nodemailer from "nodemailer";
import type { Db } from "@/db";
import { businesses, organizations, outreachMessages, products, type Connector, type Organization, type OutreachMessage } from "@/db/schema";
import { audit } from "../audit";
import { authorize } from "../autonomy/authorize";
import { recordDecision } from "../autonomy/decisions";
import { channelConnector, connectorProductId } from "../connectors/registry";
import { decryptSecret } from "../crypto";
import { hostOf, normalizeCountry } from "./contacts";
import { recipientTz } from "../timing";
import { evaluateOutreach, type OutreachEvaluation, type OutreachFacts } from "./evaluate";
import { buildFooter, composeBody, unsubscribePageUrl, unsubscribePostUrl } from "./message";
import { computeReadiness, type Readiness } from "./readiness";
import { blockedCountriesOf, dailyLimitOf, isSuppressed, settingsOf, type OutreachSettings } from "./settings";
import { unsubscribeToken } from "./tokens";

export type MailTransport = {
  sendMail(opts: {
    from: { name: string; address: string };
    to: string;
    subject: string;
    text: string;
    messageId: string;
    headers: Record<string, string>;
  }): Promise<{ messageId?: string }>;
};

export type SendDeps = {
  /** Only this organisation (the UI's "send approved now"); default: every organisation with outreach on. */
  organizationId?: number;
  now?: Date;
  /** Test seam: build the mail transport (default: nodemailer from the SMTP connector). */
  makeTransport?: (row: Connector) => MailTransport;
  /** Test seam: readiness (default: live checks). */
  readiness?: (db: Db, org: Organization, productId?: number | null) => Promise<Readiness>;
};

export type SendSummary = { organizations: number; sent: number; waitingForApproval: number; blocked: number; deferred: number; failed: number; notes: string[] };

function smtpTransport(row: Connector): MailTransport {
  let secrets: Record<string, string> = {};
  try {
    if (row.encryptedSecret) secrets = JSON.parse(decryptSecret(row.encryptedSecret)) as Record<string, string>;
  } catch {
    secrets = {};
  }
  const cfg = row.config;
  const user = secrets.user ?? String(cfg.user ?? "");
  const t = nodemailer.createTransport({
    host: String(cfg.host),
    port: Number(cfg.port ?? 587),
    secure: cfg.secure === true || cfg.secure === "true",
    auth: user ? { user, pass: secrets.pass ?? "" } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  });
  return { sendMail: (o) => t.sendMail(o) };
}

/** Everything evaluateOutreach needs, read from the database for one message. */
export async function gatherFacts(db: Db, org: Organization, m: OutreachMessage, readiness: Readiness, now: Date): Promise<OutreachFacts> {
  const s = settingsOf(org);
  const [b] = await db.select().from(businesses).where(and(eq(businesses.id, m.businessId), eq(businesses.organizationId, org.id)));
  const since = new Date(now.getTime() - 86_400_000);
  const sentRecently = await db
    .select({ id: outreachMessages.id })
    .from(outreachMessages)
    .where(and(eq(outreachMessages.organizationId, org.id), isNotNull(outreachMessages.sentAt), gte(outreachMessages.sentAt, since)));
  const recent = await db
    .select({ status: outreachMessages.status })
    .from(outreachMessages)
    .where(and(eq(outreachMessages.organizationId, org.id), isNotNull(outreachMessages.sentAt)))
    .orderBy(desc(outreachMessages.sentAt))
    .limit(50);
  const siblings = await db.select().from(outreachMessages).where(and(eq(outreachMessages.businessId, m.businessId), eq(outreachMessages.organizationId, org.id)));
  const prev = siblings.find((x) => x.step === m.step - 1 && x.sentAt);
  return {
    readinessBlockers: readiness.blockers,
    suppressed: await isSuppressed(db, org.id, m.toAddress),
    sentLast24h: sentRecently.length,
    dailyLimit: dailyLimitOf(s),
    step: m.step,
    previousStepSentAt: prev?.sentAt ?? null,
    businessReplied: !!b && (b.status === "replied" || siblings.some((x) => x.status === "replied")),
    businessActive: !!b && b.verification === "verified" && (b.status === "qualified" || b.status === "contacted"),
    country: b ? normalizeCountry(b.country, hostOf(b.website)) : "",
    blockedCountries: blockedCountriesOf(s),
    recentSends: recent.map((r) => ({ bounced: r.status === "bounced" })),
    subject: m.subject,
    body: m.body,
    hasUnsubscribeLink: m.body.includes(unsubscribePageUrl(m.id)) && m.body.includes(unsubscribeToken(m.id)),
    timeZone: recipientTz(b ? normalizeCountry(b.country, hostOf(b.website)) : "", (await db.select({ z: products.audienceZone }).from(products).where(and(eq(products.id, m.productId), eq(products.organizationId, org.id))))[0]?.z),
  };
}

/** Switches outreach off for the organisation (bounce rate). The owner must review and re-save the settings to resume. */
export async function pauseOutreach(db: Db, org: Organization, reason: string): Promise<void> {
  const s: OutreachSettings = { ...settingsOf(org), enabled: false, pausedAt: new Date().toISOString(), pausedReason: reason.slice(0, 300) };
  await db.update(organizations).set({ outreach: s }).where(eq(organizations.id, org.id));
  await recordDecision(db, { organizationId: org.id, actor: "policy", category: "outreach_email", action: "outreach.pause", rationale: reason, policyDecision: "deny", outcome: "paused" });
  await audit(db, org.id, { type: "system", id: "outreach-sender" }, "outreach.paused", "organization", { reason: reason.slice(0, 300) });
}

async function block(db: Db, org: Organization, m: OutreachMessage, ev: Pick<OutreachEvaluation, "reasons">, policyDecision: string) {
  await db.update(outreachMessages).set({ status: "blocked", policy: { decision: "block", reasons: ev.reasons } }).where(eq(outreachMessages.id, m.id));
  await recordDecision(db, {
    organizationId: org.id,
    productId: m.productId,
    actor: "policy",
    category: "outreach_email",
    action: "outreach.block",
    subjectType: "outreach_message",
    subjectId: m.id,
    rationale: ev.reasons.join(" "),
    inputs: { step: m.step, businessId: m.businessId },
    policyDecision,
    outcome: "blocked",
  });
}

/** Most waiting messages looked at per organisation in one run. */
const MAX_SCAN = 2000;

/**
 * Sends outreach that is due. Nothing leaves unless readiness passes; per message the pure policy
 * (suppression, daily limit, steps, countries, bounce rate, wording) and the autonomy authorization both apply.
 * Below autonomy level 5 every message waits for a person's approval.
 */
export async function sendDueOutreach(db: Db, deps: SendDeps = {}): Promise<SendSummary> {
  const now = deps.now ?? new Date();
  const sum: SendSummary = { organizations: 0, sent: 0, waitingForApproval: 0, blocked: 0, deferred: 0, failed: 0, notes: [] };
  const orgs = (await db.select().from(organizations)).filter((o) => settingsOf(o).enabled === true && (!deps.organizationId || o.id === deps.organizationId));
  for (const org of orgs) {
    sum.organizations++;
    const s = settingsOf(org);
    // Each product sends from its own mailbox when it has one, so the recipient sees that product's domain.
    type Sender = { readiness: Readiness; connector: Connector; transport: MailTransport; fromName: string };
    const senders = new Map<number, Sender | null>();
    const senderFor = async (productId: number): Promise<Sender | null> => {
      if (senders.has(productId)) return senders.get(productId)!;
      let sender: Sender | null = null;
      const readiness = await (deps.readiness ?? computeReadiness)(db, org, productId);
      const connector = readiness.ready ? await channelConnector(db, org.id, "email", productId) : null;
      if (!readiness.ready) sum.notes.push(`${org.name} (product ${productId}): not ready (${readiness.blockers[0] ?? "unknown"})`);
      else if (!connector) sum.notes.push(`${org.name} (product ${productId}): no operational SMTP connector`);
      else {
        const own = connectorProductId(connector) !== null;
        const fromName = (own ? String(connector.config.fromName ?? "").trim() : "") || (s.senderName ?? "").trim();
        sender = { readiness, connector, transport: (deps.makeTransport ?? smtpTransport)(connector), fromName };
      }
      senders.set(productId, sender);
      return sender;
    };
    // Pages through every waiting message (up to MAX_SCAN): messages held for the recipient's business hours, an
    // approval or a mailbox must not hide the ones behind them that can go now.
    async function* waiting() {
      let lastId = 0;
      for (let scanned = 0; scanned < MAX_SCAN; ) {
        const page = await db
          .select()
          .from(outreachMessages)
          .where(
            and(
              eq(outreachMessages.organizationId, org.id),
              inArray(outreachMessages.status, ["draft", "approved"]),
              gt(outreachMessages.id, lastId),
              or(isNull(outreachMessages.scheduledAt), lte(outreachMessages.scheduledAt, now)),
            ),
          )
          .orderBy(outreachMessages.id)
          .limit(100);
        yield* page;
        if (page.length < 100) return;
        lastId = page[page.length - 1]!.id;
        scanned += page.length;
      }
    }
    for await (const m of waiting()) {
      const sender = await senderFor(m.productId);
      if (!sender) continue;
      const { readiness, connector, transport } = sender;
      const ev = evaluateOutreach(await gatherFacts(db, org, m, readiness, now), now);
      if (ev.pause) {
        await pauseOutreach(db, org, ev.reasons.find((r) => r.startsWith("Bounce rate")) ?? "Bounce rate above 5%.");
        await block(db, org, m, ev, "deny");
        sum.blocked++;
        sum.notes.push(`${org.name}: outreach paused (bounce rate)`);
        break;
      }
      if (ev.decision === "block") {
        await block(db, org, m, ev, "deny");
        sum.blocked++;
        continue;
      }
      if (ev.decision === "defer") {
        sum.deferred++;
        continue;
      }
      const auth = await authorize(db, org, "outreach_email");
      if (auth.decision === "deny") {
        await block(db, org, m, { reasons: auth.reasons }, "deny");
        sum.blocked++;
        continue;
      }
      if (auth.decision === "approval" && m.status !== "approved") {
        const same = m.policy?.decision === "approval" && m.policy.reasons.join("|") === auth.reasons.join("|");
        if (!same) await db.update(outreachMessages).set({ policy: { decision: "approval", reasons: auth.reasons } }).where(eq(outreachMessages.id, m.id));
        sum.waitingForApproval++;
        continue;
      }
      // Claim the message so a parallel run cannot send it twice.
      const claimed = await db
        .update(outreachMessages)
        .set({ status: "queued" })
        .where(and(eq(outreachMessages.id, m.id), inArray(outreachMessages.status, ["draft", "approved"])))
        .returning({ id: outreachMessages.id });
      if (claimed.length === 0) continue;
      const fromAddress = String(connector.config.fromAddress ?? "");
      const messageId = `<${crypto.randomUUID()}@${fromAddress.split("@")[1] ?? "localhost"}>`;
      try {
        await transport.sendMail({
          from: { name: sender.fromName, address: fromAddress },
          to: m.toAddress,
          subject: m.subject,
          text: m.body,
          messageId,
          headers: {
            "List-Unsubscribe": `<${unsubscribePostUrl(m.id)}>`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            "X-Aura-Idempotency-Key": m.idempotencyKey,
          },
        });
        await db.update(outreachMessages).set({ status: "sent", sentAt: now, messageId, error: "", policy: { decision: auth.decision, reasons: auth.reasons } }).where(eq(outreachMessages.id, m.id));
        await db.update(businesses).set({ status: "contacted", updatedAt: new Date() }).where(and(eq(businesses.id, m.businessId), eq(businesses.organizationId, org.id), eq(businesses.status, "qualified")));
        await recordDecision(db, {
          organizationId: org.id,
          productId: m.productId,
          actor: m.status === "approved" ? "user" : "autopilot",
          category: "outreach_email",
          action: "outreach.send",
          subjectType: "outreach_message",
          subjectId: m.id,
          rationale: `Step ${m.step} sent to a public role address (${m.toAddress.split("@")[1]}). ${m.status === "approved" ? "Approved by a person." : auth.reasons.join(" ")}`,
          inputs: { step: m.step, businessId: m.businessId, dailyLimit: dailyLimitOf(s) },
          policyDecision: auth.decision,
          outcome: "sent",
        });
        await audit(db, org.id, { type: "system", id: "outreach-sender" }, "outreach.sent", `outreach:${m.id}`, { businessId: m.businessId, step: m.step });
        sum.sent++;
      } catch (e) {
        const msg = (e instanceof Error ? e.message : "Send failed").slice(0, 300);
        await db.update(outreachMessages).set({ status: "failed", error: msg }).where(eq(outreachMessages.id, m.id));
        await recordDecision(db, { organizationId: org.id, productId: m.productId, actor: "autopilot", category: "outreach_email", action: "outreach.send", subjectType: "outreach_message", subjectId: m.id, rationale: "Sending failed.", policyDecision: auth.decision, outcome: `failed: ${msg}` });
        sum.failed++;
      }
    }
  }
  return sum;
}

/* ---------------- person-driven changes to queued messages ---------------- */

/** A person edits the subject and text of a waiting message; the compliance footer is rebuilt by the system. */
export async function editOutreachMessage(db: Db, org: Organization, id: number, input: { subject: string; text: string }): Promise<boolean> {
  const [m] = await db.select().from(outreachMessages).where(and(eq(outreachMessages.id, id), eq(outreachMessages.organizationId, org.id)));
  if (!m || (m.status !== "draft" && m.status !== "approved")) return false;
  const [b] = await db.select().from(businesses).where(and(eq(businesses.id, m.businessId), eq(businesses.organizationId, org.id)));
  const s = settingsOf(org);
  const footer = buildFooter({ senderName: (s.senderName ?? "").trim(), postalAddress: (s.postalAddress ?? "").trim(), website: b?.website ?? "", messageId: m.id });
  await db
    .update(outreachMessages)
    .set({ subject: input.subject.trim().slice(0, 200), body: composeBody(input.text.slice(0, 4000), footer), status: "draft", policy: null })
    .where(eq(outreachMessages.id, id));
  return true;
}

export async function setOutreachStatus(db: Db, organizationId: number, id: number, from: OutreachMessage["status"][], to: OutreachMessage["status"]): Promise<boolean> {
  const rows = await db
    .update(outreachMessages)
    .set({ status: to })
    .where(and(eq(outreachMessages.id, id), eq(outreachMessages.organizationId, organizationId), inArray(outreachMessages.status, from)))
    .returning({ id: outreachMessages.id });
  return rows.length > 0;
}
