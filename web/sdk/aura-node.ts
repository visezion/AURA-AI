/**
 * AURA server SDK: one file, no dependencies (Node 18+ fetch and node:crypto).
 * Reports real events from your own server: sign-ups, trials, purchases, renewals, cancellations, refunds.
 * Every non-visit event needs your own `externalId`, so retries and replays never double count.
 */
import { createHmac } from "node:crypto";

export const EVENT_KINDS = [
  "visit",
  "signup",
  "download",
  "trial",
  "activation",
  "purchase",
  "subscription",
  "payment",
  "renewal",
  "cancellation",
  "refund",
  "custom",
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export type AuraEvent = {
  /** Product slug or numeric id. Defaults to AuraOptions.product. */
  product?: string | number;
  kind: EventKind;
  /** Your own id for the event (order id, subscription id...). Required except for kind "visit". */
  externalId?: string;
  /** Major units, e.g. 19.99. Send refunds as a positive number with kind "refund". */
  value?: number;
  currency?: string;
  occurredAt?: Date | string;
  /** The aura_ref value your landing page received from an AURA tracked link. */
  auraRef?: string;
  utm?: { source?: string; medium?: string; campaign?: string; content?: string };
  /** Path of the page for visits. */
  page?: string;
  /** AURA landing page id and experiment variant, when the sign-up came from one. */
  pageId?: number;
  variant?: string;
  note?: string;
};

export type AuraOptions = {
  /** Server key (aura_...) with the events:write scope. Keep it on the server. */
  apiKey: string;
  /** Present when the key has a signing secret (whsec_...): requests are then signed automatically. */
  signingSecret?: string;
  /** Default https://your-aura-host */
  baseUrl: string;
  product?: string | number;
  /** Total attempts per request, default 4. */
  maxAttempts?: number;
  /** Base delay in ms for exponential backoff, default 500. */
  retryDelayMs?: number;
  fetch?: typeof fetch;
};

export type TrackResult = { duplicate?: boolean; id?: number; visit?: boolean; signed?: boolean };
export type BatchResult = {
  signed: boolean;
  created: number;
  duplicates: number;
  visits: number;
  errors: number;
  results: ({ index: number; status: "created" | "duplicate"; id: number } | { index: number; status: "visit" } | { index: number; status: "error"; error: string; code: number })[];
};

export class AuraError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = "AuraError";
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Aura {
  private readonly o: Required<Pick<AuraOptions, "maxAttempts" | "retryDelayMs">> & AuraOptions;

  constructor(options: AuraOptions) {
    if (!options.apiKey) throw new Error("Aura: apiKey is required");
    if (!options.baseUrl) throw new Error("Aura: baseUrl is required");
    this.o = { maxAttempts: 4, retryDelayMs: 500, ...options };
  }

  /** Sends one event. Returns { duplicate: true } when the externalId was already recorded. */
  async track(event: AuraEvent): Promise<TrackResult> {
    return (await this.post("/api/v1/events", this.prepare(event))) as TrackResult;
  }

  /** Sends up to 100 events in one request. Each result reports created, duplicate, visit or error. */
  async trackBatch(events: AuraEvent[]): Promise<BatchResult> {
    if (events.length === 0 || events.length > 100) throw new Error("Aura: trackBatch takes 1 to 100 events");
    return (await this.post("/api/v1/events", { events: events.map((e) => this.prepare(e)) })) as BatchResult;
  }

  private prepare(e: AuraEvent): Record<string, unknown> {
    const product = e.product ?? this.o.product;
    if (product === undefined) throw new Error("Aura: set product on the client or on the event");
    if (e.kind !== "visit" && !e.externalId) throw new Error(`Aura: externalId is required for kind "${e.kind}" (it makes retries safe)`);
    const occurredAt = e.occurredAt instanceof Date ? e.occurredAt.toISOString() : e.occurredAt;
    return { ...e, product, occurredAt };
  }

  private async post(path: string, payload: unknown): Promise<unknown> {
    const body = JSON.stringify(payload);
    const doFetch = this.o.fetch ?? fetch;
    let last: unknown;
    for (let attempt = 1; attempt <= this.o.maxAttempts; attempt++) {
      // Re-sign on every attempt: the timestamp must stay within five minutes of the server clock.
      const headers: Record<string, string> = { "content-type": "application/json", authorization: `Bearer ${this.o.apiKey}` };
      if (this.o.signingSecret) {
        const t = Math.floor(Date.now() / 1000);
        headers["x-aura-signature"] = `t=${t},v1=${createHmac("sha256", this.o.signingSecret).update(`${t}.${body}`).digest("hex")}`;
      }
      try {
        const res = await doFetch(new URL(path, this.o.baseUrl), { method: "POST", headers, body });
        const text = await res.text();
        const data: unknown = text ? JSON.parse(text) : {};
        if (res.ok) return data;
        const message = (data as { error?: string }).error ?? `HTTP ${res.status}`;
        last = new AuraError(message, res.status, data);
        // Only throttling and server faults are worth retrying; 4xx means the request itself is wrong.
        if (res.status !== 429 && res.status < 500) throw last;
        const retryAfter = Number(res.headers.get("retry-after"));
        if (attempt < this.o.maxAttempts) await sleep(retryAfter > 0 ? retryAfter * 1000 : this.o.retryDelayMs * 2 ** (attempt - 1));
      } catch (err) {
        if (err instanceof AuraError && err.status < 500 && err.status !== 429) throw err;
        last = err;
        if (attempt < this.o.maxAttempts) await sleep(this.o.retryDelayMs * 2 ** (attempt - 1));
      }
    }
    throw last instanceof Error ? last : new Error("Aura: request failed");
  }
}
