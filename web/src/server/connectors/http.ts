import { ConnectorError } from "./types";

export const CONNECTOR_TIMEOUT_MS = 20_000;

export type CallInit = {
  method?: string;
  headers?: Record<string, string>;
  body?: string | URLSearchParams | FormData | Uint8Array;
  signal?: AbortSignal;
  /** Longer than the default for uploads. */
  timeoutMs?: number;
  /** True for requests that create something: a lost answer then means "may or may not exist". */
  sends?: boolean;
};

/** fetch with a timeout, no redirects, and errors that say whether retrying is safe. */
export async function connectorFetch(service: string, url: string, init: CallInit = {}): Promise<Response> {
  const signals = [AbortSignal.timeout(init.timeoutMs ?? CONNECTOR_TIMEOUT_MS)];
  if (init.signal) signals.push(init.signal);
  try {
    return await fetch(url, {
      method: init.method ?? "GET",
      headers: { Accept: "application/json", ...init.headers },
      body: init.body as BodyInit | undefined,
      redirect: "error",
      signal: AbortSignal.any(signals),
    });
  } catch (err) {
    const reason = err instanceof Error ? err.name : "error";
    if (init.sends) throw new ConnectorError(`Request to ${service} ended without a response (${reason}); the post may or may not exist.`, true, true);
    throw new ConnectorError(`Could not reach ${service} (${reason}).`, true);
  }
}

/** Reads a short error detail from common JSON error shapes. */
export async function errorDetail(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    const pick = (v: unknown): string | undefined =>
      typeof v === "string" ? v : v && typeof v === "object" ? pick((v as Record<string, unknown>).message ?? (v as Record<string, unknown>).detail) : undefined;
    return (pick(j.error_description) ?? pick(j.message) ?? pick(j.detail) ?? pick(j.error) ?? pick(j.title) ?? text).slice(0, 300);
  } catch {
    return text.replace(/\s+/g, " ").slice(0, 300);
  }
}

/** Turns a failed response into a ConnectorError with honest retry semantics. */
export async function failResponse(service: string, res: Response, reconnectHint: string): Promise<never> {
  const detail = await errorDetail(res);
  if (res.status === 401) throw new ConnectorError(`${service} rejected the credentials — ${reconnectHint}.${detail ? ` (${detail})` : ""}`, false, false, true);
  // OAuth token endpoints answer 400 when the refresh token was revoked or has expired.
  if (res.status === 400 && /invalid_grant|expired or revoked|revoked|refresh token.*(invalid|expired)/i.test(detail)) {
    throw new ConnectorError(`${service} no longer accepts the saved sign-in — ${reconnectHint}. (${detail})`, false, false, true);
  }
  if (res.status === 403) throw new ConnectorError(`${service} refused: ${detail || "not permitted"}.`, false);
  if (res.status === 429) throw new ConnectorError(`${service} rate limit reached; will retry later.`, true);
  if (res.status >= 500) throw new ConnectorError(`${service} is unavailable (HTTP ${res.status}).`, true);
  throw new ConnectorError(`${service} returned HTTP ${res.status}${detail ? `: ${detail}` : ""}.`, false);
}

export function healthFromError(err: unknown): { ok: false; status: "restricted" | "error"; error: string } {
  const msg = err instanceof Error ? err.message : "Check failed";
  const restricted = err instanceof ConnectorError && !err.retryable;
  return { ok: false, status: restricted ? "restricted" : "error", error: msg };
}

/** Requires https (or http on this computer, for tests and local servers). */
export function safeBaseUrl(raw: string, service: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ConnectorError(`${service} address is not a valid URL.`, false);
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw new ConnectorError(`${service} address must start with https://.`, false);
  return url;
}

const URL_RE = /https?:\/\/[^\s<>"')\]]+[^\s<>"')\].,;:!?]/g;

/** Links in a text with their UTF-8 byte ranges (Bluesky facets count bytes, not characters). */
export function linkRanges(text: string): { uri: string; byteStart: number; byteEnd: number }[] {
  const enc = new TextEncoder();
  const out: { uri: string; byteStart: number; byteEnd: number }[] = [];
  for (const m of text.matchAll(URL_RE)) {
    const byteStart = enc.encode(text.slice(0, m.index)).length;
    out.push({ uri: m[0], byteStart, byteEnd: byteStart + enc.encode(m[0]).length });
  }
  return out;
}

export function stripLinks(text: string): string {
  return text
    .replace(URL_RE, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/** Splits "# Title\n\nbody" into a title and the rest (blog posts). */
export function splitTitle(markdown: string, fallback: string): { title: string; body: string } {
  const m = markdown.match(/^\s*#\s+(.+)\n?/);
  if (m) return { title: m[1]!.trim().slice(0, 200), body: markdown.slice(m[0].length).trim() };
  const first = markdown.trim().split("\n")[0] ?? "";
  return { title: (first.length > 10 && first.length <= 120 ? first : fallback).slice(0, 200), body: markdown.trim() };
}

export const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/** Short text for a failed media upload, to record in the action result. */
export const mediaFailureNote = (kind: string, err: unknown): string => `Posted without the ${kind}: ${(err instanceof Error ? err.message : "upload failed").slice(0, 300)}`;

/** A fresh ArrayBuffer-backed Blob (fetch/FormData need Blob parts, not Uint8Array views). */
export function toBlob(bytes: Uint8Array, mime: string): Blob {
  return new Blob([bytes as BlobPart], { type: mime });
}
