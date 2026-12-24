import { ImapFlow } from "imapflow";
import { parseMail, decodeMimeWords, stripQuoted } from "./mime";

export type ImapConfig = { host: string; port: number; secure: boolean; user: string; password: string; mailbox: string };

export type RawInbound = {
  uid: number;
  messageId: string;
  inReplyTo: string;
  references: string[];
  from: string;
  subject: string;
  date: Date;
  autoSubmitted: string;
  precedence: string;
  contentType: string;
  text: string;
  isDsn: boolean;
  failedRecipients: string[];
};

export type ImapBatch = { messages: RawInbound[]; uidValidity: number; maxUid: number };

const addr = (v: string) => (/<([^<>\s]+@[^<>\s]+)>/.exec(v)?.[1] ?? v.trim()).toLowerCase();

/** Reads messages newer than `sinceUid` (or the last 14 days on the first sync). Read-only: nothing is deleted or flagged. */
export async function fetchImap(cfg: ImapConfig, sinceUid: number | null, uidValidityKnown: number | null, max = 50): Promise<ImapBatch> {
  const client = new ImapFlow({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: { user: cfg.user, pass: cfg.password },
    logger: false,
    socketTimeout: 30_000,
    greetingTimeout: 15_000,
  });
  await client.connect();
  try {
    const lock = await client.getMailboxLock(cfg.mailbox, { readOnly: true });
    try {
      const uidValidity = Number((client.mailbox as { uidValidity?: bigint | number }).uidValidity ?? 0);
      let uids: number[];
      if (sinceUid && uidValidityKnown === uidValidity) {
        uids = ((await client.search({ uid: `${sinceUid + 1}:*` }, { uid: true })) || []).filter((u) => u > sinceUid);
      } else {
        uids = (await client.search({ since: new Date(Date.now() - 14 * 86_400_000) }, { uid: true })) || [];
      }
      uids = uids.sort((a, b) => a - b).slice(0, max);
      const messages: RawInbound[] = [];
      if (uids.length) {
        for await (const msg of client.fetch(uids.join(","), { uid: true, source: { maxLength: 300_000 }, internalDate: true }, { uid: true })) {
          if (!msg.source) continue;
          const p = parseMail(msg.source.toString("utf8"));
          const h = p.headers;
          messages.push({
            uid: msg.uid,
            messageId: (h["message-id"] ?? `<uid-${msg.uid}@${cfg.host}>`).trim(),
            inReplyTo: (h["in-reply-to"] ?? "").trim(),
            references: (h["references"] ?? "").split(/\s+/).filter(Boolean),
            from: addr(decodeMimeWords(h["from"] ?? "")),
            subject: decodeMimeWords(h["subject"] ?? "").slice(0, 300),
            date: msg.internalDate instanceof Date ? msg.internalDate : new Date(),
            autoSubmitted: (h["auto-submitted"] ?? "").toLowerCase(),
            precedence: (h["precedence"] ?? "").toLowerCase(),
            contentType: (h["content-type"] ?? "").toLowerCase(),
            text: stripQuoted(p.text).slice(0, 2000),
            isDsn: p.isDsn,
            failedRecipients: p.failedRecipients,
          });
        }
      }
      return { messages, uidValidity, maxUid: messages.reduce((m, x) => Math.max(m, x.uid), sinceUid ?? 0) };
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => undefined);
  }
}
