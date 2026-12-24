import nodemailer from "nodemailer";
import { ConnectorError, type HealthResult } from "./types";

export type SmtpConfig = {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  fromAddress: string;
  fromName: string;
};

export type SendEmailInput = { to: string; subject: string; text: string; unsubscribeUrl: string; idempotencyKey: string };

function classify(err: unknown): ConnectorError {
  const e = err as { code?: string; responseCode?: number; message?: string };
  const code = e.code ?? "";
  const rc = e.responseCode ?? 0;
  if (code === "EAUTH" || code === "EENVELOPE" || (rc >= 500 && rc < 600 && rc !== 503)) {
    return new ConnectorError(
      code === "EAUTH" ? "SMTP login was rejected — check the username and password." : `SMTP server refused the message (${code || rc}).`,
      false,
    );
  }
  if (["ECONNECTION", "ETIMEDOUT", "ESOCKET", "ECONNREFUSED", "ECONNRESET", "EDNS", "ENOTFOUND"].includes(code) || (rc >= 400 && rc < 500)) {
    return new ConnectorError(`SMTP server unreachable or busy (${code || rc}).`, true);
  }
  return new ConnectorError("SMTP error.", true);
}

export function createSmtpConnector(cfg: SmtpConfig) {
  const transporter = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 10_000,
  });

  return {
    capabilities: { publish: false, metrics: false, email: true },

    async check(): Promise<HealthResult> {
      try {
        await transporter.verify();
        return { ok: true, status: "operational", accountLabel: cfg.fromAddress };
      } catch (err) {
        const ce = classify(err);
        return { ok: false, status: ce.retryable ? "error" : "restricted", error: ce.message };
      }
    },

    async send(input: SendEmailInput): Promise<{ messageId: string }> {
      const text = `${input.text.trimEnd()}\n\n--\nTo stop receiving these emails, unsubscribe: ${input.unsubscribeUrl}\n`;
      try {
        const info = await transporter.sendMail({
          from: cfg.fromName ? { name: cfg.fromName, address: cfg.fromAddress } : cfg.fromAddress,
          to: input.to,
          subject: input.subject,
          text,
          headers: {
            "List-Unsubscribe": `<${input.unsubscribeUrl}>`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            "X-Aura-Idempotency-Key": input.idempotencyKey,
          },
        });
        return { messageId: String(info.messageId ?? "") };
      } catch (err) {
        throw classify(err);
      }
    },
  };
}
