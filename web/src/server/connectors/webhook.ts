import crypto from "node:crypto";
import { connectorFetch, errorDetail, healthFromError, safeBaseUrl } from "./http";
import { ConnectorError, type HealthResult } from "./types";

const SERVICE = "Webhook";

/** X-Aura-Signature value: t=<unix seconds>,v1=<hex hmac-sha256(secret, t + "." + body)>. */
export function signWebhook(secret: string, body: string, t: number): string {
  return `t=${t},v1=${crypto.createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
}

/** Verifies a signature header the way a receiver should (constant-time, with a time tolerance). */
export function verifyWebhookSignature(secret: string, body: string, header: string, toleranceSeconds = 300, now = Date.now()): boolean {
  const m = header.match(/^t=(\d+),v1=([0-9a-f]{64})$/);
  if (!m) return false;
  const t = Number(m[1]);
  if (Math.abs(now / 1000 - t) > toleranceSeconds) return false;
  const expected = Buffer.from(signWebhook(secret, body, t).split("v1=")[1]!, "hex");
  return crypto.timingSafeEqual(expected, Buffer.from(m[2]!, "hex"));
}

/** Sends signed JSON to the owner's own endpoint (https only; http only for this computer). */
export function createWebhookConnector(opts: { url: string; secret: string }) {
  const url = safeBaseUrl(opts.url, SERVICE);
  if (!opts.secret) throw new ConnectorError("Webhook secret is missing.", false);

  async function post(payload: unknown, signal?: AbortSignal): Promise<{ status: number; json: Record<string, unknown> }> {
    const body = JSON.stringify(payload);
    const t = Math.floor(Date.now() / 1000);
    const res = await connectorFetch(SERVICE, url.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Aura-Signature": signWebhook(opts.secret, body, t), "User-Agent": "AURA-webhook" },
      body,
      signal,
      sends: true,
    });
    if (!res.ok) {
      const detail = await errorDetail(res);
      throw new ConnectorError(`Webhook endpoint returned HTTP ${res.status}${detail ? `: ${detail}` : ""}.`, res.status >= 500 || res.status === 429);
    }
    let json: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(await res.text());
      if (parsed && typeof parsed === "object") json = parsed as Record<string, unknown>;
    } catch {
      /* an empty or non-JSON 2xx answer is fine */
    }
    return { status: res.status, json };
  }

  return {
    host: url.host,
    send: post,
    async check(): Promise<HealthResult> {
      try {
        await post({ event: "aura.ping", sentAt: new Date().toISOString() });
        return { ok: true, status: "operational", accountLabel: url.host };
      } catch (err) {
        return healthFromError(err);
      }
    },
  };
}
export type WebhookConnector = ReturnType<typeof createWebhookConnector>;
