import dns from "node:dns";
import net from "node:net";
import { neutralizeUntrusted } from "./ai/untrusted";

export type SafeFetchResult = { url: string; status: number; contentType: string; text: string };

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 4;
const TIMEOUT_MS = 15_000;
const ALLOWED_TYPES = [
  "text/html",
  "text/plain",
  "text/markdown",
  "application/json",
  "application/xml",
  "text/xml",
  "application/rss+xml",
  "application/atom+xml",
  "application/feed+json",
];
const DEFAULT_ACCEPT = "text/html,text/plain,application/json,application/xml;q=0.9";

function v4Private(ip: string): boolean {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && p[2] === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

export function isPrivateAddress(ip: string): boolean {
  const addr = ip.replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  if (net.isIPv4(addr)) return v4Private(addr);
  if (!net.isIPv6(addr)) return true;
  if (addr === "::" || addr === "::1") return true;
  const mapped = addr.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return v4Private(mapped[1]!);
  const mappedHex = addr.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1]!, 16);
    const lo = parseInt(mappedHex[2]!, 16);
    return v4Private(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  const first = parseInt(addr.split(":")[0] || "0", 16);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((first & 0xff00) === 0xff00) return true; // multicast
  return false;
}

async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Invalid URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Only http and https URLs are allowed.");
  if (url.username || url.password) throw new Error("URLs with credentials are not allowed.");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("That host is not allowed.");
  }
  if (net.isIP(host)) {
    if (isPrivateAddress(host)) throw new Error("That address is not allowed.");
    return url;
  }
  const addrs = await dns.promises.lookup(host, { all: true });
  if (addrs.length === 0 || addrs.some((a) => isPrivateAddress(a.address))) throw new Error("That host resolves to a private address.");
  return url;
}

async function readBytes(res: Response, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(), truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      chunks.push(value.subarray(0, value.byteLength - (total - maxBytes)));
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
  }
  return { bytes: new Uint8Array(Buffer.concat(chunks)), truncated };
}

async function readLimited(res: Response): Promise<string> {
  return new TextDecoder("utf-8", { fatal: false }).decode((await readBytes(res, MAX_BYTES)).bytes);
}

export type SafeBytesResult = { url: string; status: number; contentType: string; bytes: Uint8Array };

/**
 * Fetches a public file as bytes (images, stylesheets, fonts) with the same address checks as safeFetch.
 * Only the listed content types are accepted; a file larger than `maxBytes` is refused rather than cut.
 */
export async function safeFetchBytes(rawUrl: string, opts: { types: string[]; maxBytes: number; accept?: string; signal?: AbortSignal; timeoutMs?: number; userAgent?: string }): Promise<SafeBytesResult> {
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
  let current = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const url = await assertPublicUrl(current);
    const res = await fetch(url, { redirect: "manual", signal, headers: { "User-Agent": opts.userAgent ?? "AuraBot/1.0 (brand import)", Accept: opts.accept ?? "*/*" } });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      await res.body?.cancel();
      current = new URL(res.headers.get("location")!, url).toString();
      continue;
    }
    const contentType = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (!res.ok || !opts.types.includes(contentType)) {
      await res.body?.cancel();
      throw new Error(res.ok ? `Unsupported content type: ${contentType || "unknown"}.` : `HTTP ${res.status}`);
    }
    const { bytes, truncated } = await readBytes(res, opts.maxBytes);
    if (truncated) throw new Error("File too large.");
    return { url: url.toString(), status: res.status, contentType, bytes };
  }
  throw new Error("Too many redirects.");
}

/** Fetches a public web page. The result is untrusted data, never instructions. */
export async function safeFetch(rawUrl: string, opts: { signal?: AbortSignal; accept?: string; headers?: Record<string, string> } = {}): Promise<SafeFetchResult> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
  let current = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const url = await assertPublicUrl(current);
    const res = await fetch(url, {
      redirect: "manual",
      signal,
      headers: { "User-Agent": "AuraBot/1.0 (marketing research)", Accept: opts.accept ?? DEFAULT_ACCEPT, ...opts.headers },
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      await res.body?.cancel();
      current = new URL(res.headers.get("location")!, url).toString();
      continue;
    }
    const contentType = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (!ALLOWED_TYPES.includes(contentType)) {
      await res.body?.cancel();
      throw new Error(`Unsupported content type: ${contentType || "unknown"}.`);
    }
    return { url: url.toString(), status: res.status, contentType, text: await readLimited(res) };
  }
  throw new Error("Too many redirects.");
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&mdash;/g, "—")
    .replace(/&ndash;/g, "–")
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => safeCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n: string) => safeCodePoint(Number(n)))
    .replace(/&amp;/g, "&");
}

function safeCodePoint(n: number): string {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
}

export function htmlToText(html: string, maxChars = 20000): string {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<\/?(p|div|br|li|ul|ol|h[1-6]|tr|td|th|dt|dd|hr|table|section|article|header|footer|nav|main|blockquote|pre)\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, "");
  return neutralizeUntrusted(decodeEntities(text))
    .replace(/[ \t\f\v\r]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, maxChars);
}

export function extractTitle(html: string): string {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? decodeEntities(m[1]!.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim().slice(0, 300) : "";
}
