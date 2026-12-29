import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { and, asc, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { aiProviders, aiUsage } from "@/db/schema";
import { baseUrlFor } from "../ai/adapters";
import { providerConfig } from "../ai/gateway";
import { fetchPublicPage } from "../research/web";
import { htmlToText, safeFetch } from "../safe-fetch";
import { MAX_MEDIA_BYTES } from "./files";

/**
 * Turns uploaded files and links into plain text for Teach Aura. Nothing here stores the text: the caller reads
 * the lessons from it and drops it.
 */

/** Thrown for expected failures. The message is shown to the owner as is, so keep it plain and actionable. */
export class TeachError extends Error {}

export type Extracted = { text: string; title?: string };
export type ExtractCtx = { db: Db; organizationId: number; productId?: number | null; signal?: AbortSignal };

/** Most text kept from one source (characters); more than a long book. */
export const MAX_TEXT_CHARS = 3_000_000;
/** Below this, a PDF is treated as scanned pages with no text layer. */
const MIN_PDF_CHARS = 200;

/* ------------------------------ Zip reader ------------------------------ */

export type ZipLimits = { maxEntries: number; maxTotalBytes: number };
const DEFAULT_ZIP_LIMITS: ZipLimits = { maxEntries: 5000, maxTotalBytes: 60 * 1024 * 1024 };

export type ZipArchive = { names: string[]; read(name: string): Buffer | null };

/**
 * Minimal zip reader (central directory, stored and deflate entries). Guards against zip bombs: the entry count,
 * the declared total size and the bytes actually inflated are all capped, and no entry is ever written to disk.
 */
export function openZip(buf: Buffer, limits: ZipLimits = DEFAULT_ZIP_LIMITS): ZipArchive {
  const bad = () => new TeachError("This file looks damaged, so Aura could not open it.");
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw bad();
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) throw new TeachError("This archive is too large or uses a format Aura does not support.");
  if (count > limits.maxEntries) throw new TeachError("This file holds too many parts to read safely.");

  type Entry = { method: number; comp: number; size: number; offset: number };
  const entries = new Map<string, Entry>();
  let pos = cdOffset;
  let declared = 0;
  for (let n = 0; n < count; n++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) throw bad();
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const comp = buf.readUInt32LE(pos + 20);
    const size = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const offset = buf.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen > buf.length) throw bad();
    const name = buf.toString("utf8", pos + 46, pos + 46 + nameLen);
    pos += 46 + nameLen + extraLen + commentLen;
    if (flags & 1) throw new TeachError("This file is password protected, so Aura cannot read it.");
    declared += size;
    if (declared > limits.maxTotalBytes) throw new TeachError("This file expands to far more than it should, so Aura will not open it.");
    if (!name.endsWith("/")) entries.set(name, { method, comp, size, offset });
  }

  let inflated = 0;
  return {
    names: [...entries.keys()],
    read(name) {
      const e = entries.get(name);
      if (!e) return null;
      if (e.offset + 30 > buf.length || buf.readUInt32LE(e.offset) !== 0x04034b50) throw bad();
      const start = e.offset + 30 + buf.readUInt16LE(e.offset + 26) + buf.readUInt16LE(e.offset + 28);
      const raw = buf.subarray(start, start + e.comp);
      if (raw.length !== e.comp) throw bad();
      if (e.method === 0) return Buffer.from(raw);
      if (e.method !== 8) throw new TeachError("This file uses a compression method Aura does not support.");
      inflated += e.size;
      if (inflated > limits.maxTotalBytes) throw new TeachError("This file expands to far more than it should, so Aura will not open it.");
      try {
        // maxOutputLength stops an entry that lies about its size from filling memory.
        return inflateRawSync(raw, { maxOutputLength: e.size + 1 });
      } catch {
        throw bad();
      }
    },
  };
}

/* ----------------------------- Text helpers ----------------------------- */

function xmlDecode(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => codePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n: string) => codePoint(Number(n)))
    .replace(/&amp;/g, "&");
}
const codePoint = (n: number) => (Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "");

/** Tidies whitespace: trims lines, at most one blank line between paragraphs. */
function tidy(text: string): string {
  return text
    .replace(/[ \t\f\v\r]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeBytes(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString("utf16le", 2);
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return bytes.toString("utf8", 3);
  return bytes.toString("utf8");
}

/** DOCX: paragraphs of word/document.xml become lines. Field codes and markup are dropped. */
export function docxToText(buf: Buffer): string {
  const zip = openZip(buf);
  const xml = zip.read("word/document.xml");
  if (!xml) throw new TeachError("This does not look like a Word document.");
  const text = xml
    .toString("utf8")
    .replace(/<w:instrText\b[\s\S]*?<\/w:instrText>/g, "")
    .replace(/<w:tab\s*\/>/g, "\t")
    .replace(/<w:(?:br|cr)\b[^>]*\/>/g, "\n")
    .replace(/<\/w:p>/g, "\n")
    .replace(/<[^>]*>/g, "");
  return tidy(xmlDecode(text));
}

const attr = (tag: string, name: string): string => new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag)?.slice(1).find((v) => v !== undefined) ?? "";

/** EPUB: reads the OPF reading order (spine) and joins the XHTML chapters as text. */
export function epubToText(buf: Buffer): string {
  const zip = openZip(buf);
  const container = zip.read("META-INF/container.xml")?.toString("utf8");
  const opfPath = container ? attr(/<rootfile\b[^>]*>/i.exec(container)?.[0] ?? "", "full-path") : "";
  const opf = opfPath ? zip.read(opfPath)?.toString("utf8") : null;
  if (!opf) throw new TeachError("This does not look like an EPUB book.");
  const dir = path.posix.dirname(opfPath);
  const manifest = new Map<string, { href: string; type: string }>();
  for (const tag of opf.match(/<item\b[^>]*>/gi) ?? []) manifest.set(attr(tag, "id"), { href: attr(tag, "href"), type: attr(tag, "media-type") });
  const parts: string[] = [];
  let total = 0;
  for (const ref of opf.match(/<itemref\b[^>]*>/gi) ?? []) {
    const item = manifest.get(attr(ref, "idref"));
    if (!item || !/html/i.test(item.type)) continue;
    let href = item.href.split("#")[0]!;
    try {
      href = decodeURIComponent(href);
    } catch {
      /* keep as written */
    }
    const html = zip.read(path.posix.normalize(path.posix.join(dir === "." ? "" : dir, href)));
    if (!html) continue;
    const text = htmlToText(html.toString("utf8"), MAX_TEXT_CHARS);
    if (!text) continue;
    parts.push(text);
    total += text.length;
    if (total > MAX_TEXT_CHARS) break;
  }
  return parts.join("\n\n");
}

/* --------------------------------- PDF ---------------------------------- */

async function pdfToText(bytes: Buffer): Promise<string> {
  const { getDocumentProxy, extractText } = await import("unpdf");
  let text: string;
  try {
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    text = (await extractText(pdf, { mergePages: true })).text;
  } catch (e) {
    if (/password/i.test((e as Error).message)) throw new TeachError("This PDF is password protected, so Aura cannot read it.");
    throw new TeachError("Aura could not read this PDF. It may be damaged.");
  }
  text = tidy(text);
  if (text.length < MIN_PDF_CHARS) {
    throw new TeachError("This PDF has no readable text (it looks like scanned pages). Upload a text version, or paste the text instead.");
  }
  return text;
}

/* --------------------------- Type detection ----------------------------- */

export type FileKind = "pdf" | "zip" | "media" | "text";

/** Decides what a file really is from its first bytes (the extension is only a hint for plain text). */
export function sniffKind(b: Buffer, ext: string): FileKind | null {
  if (b.length >= 5 && b.toString("latin1", 0, 5) === "%PDF-") return "pdf";
  if (b.length >= 4 && b.readUInt32LE(0) === 0x04034b50) return "zip";
  if (isMedia(b)) return "media";
  if (ext === "txt" || ext === "md") {
    const head = b.subarray(0, 8000);
    const utf16 = head[0] === 0xff && head[1] === 0xfe;
    if (utf16 || !head.includes(0)) return "text";
  }
  return null;
}

function isMedia(b: Buffer): boolean {
  if (b.length < 12) return false;
  if (b.toString("latin1", 0, 3) === "ID3") return true; // mp3 with tags
  if (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0) return true; // mp3 frame sync
  if (b.toString("latin1", 4, 8) === "ftyp") return true; // mp4 / m4a
  if (b.readUInt32BE(0) === 0x1a45dfa3) return true; // webm / matroska
  return b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WAVE";
}

/* ----------------------------- Speech to text --------------------------- */

/** Rough Whisper price: $0.006 per minute (6000 micro-dollars). */
const WHISPER_MICROS_PER_MINUTE = 6000;

/**
 * Speech-to-text with OpenAI Whisper through the organization's OpenAI provider. The cost is an estimate (the file's
 * length is not known without decoding it): one minute per megabyte, which is slightly high for compressed audio.
 * It is recorded in ai_usage so it shows in the spend totals; there is no budget reservation for it.
 */
async function transcribe(ctx: ExtractCtx, bytes: Buffer, ext: string): Promise<string> {
  const [provider] = await ctx.db
    .select()
    .from(aiProviders)
    .where(and(eq(aiProviders.organizationId, ctx.organizationId), eq(aiProviders.kind, "openai"), eq(aiProviders.enabled, true)))
    .orderBy(asc(aiProviders.id))
    .limit(1);
  const cfg = provider ? providerConfig(provider) : null;
  if (!provider || !cfg?.apiKey) throw new TeachError("Add an OpenAI key in Settings › AI to read videos");

  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(bytes)]), `audio.${ext}`);
  form.append("model", "whisper-1");
  form.append("response_format", "json");
  const started = Date.now();
  const timeout = AbortSignal.timeout(Math.max(cfg.timeoutMs, 10 * 60_000));
  let res: Response;
  try {
    res = await fetch(`${baseUrlFor(cfg)}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.apiKey}` },
      body: form,
      signal: ctx.signal ? AbortSignal.any([timeout, ctx.signal]) : timeout,
    });
  } catch (e) {
    if (ctx.signal?.aborted) throw e;
    throw new TeachError("Aura could not reach OpenAI to read the recording. Try again later.");
  }
  const body = (await res.json().catch(() => ({}))) as { text?: string; error?: { message?: string } };
  const minutes = Math.max(1, bytes.length / (1024 * 1024));
  await ctx.db
    .insert(aiUsage)
    .values({
      organizationId: ctx.organizationId,
      productId: ctx.productId ?? null,
      agent: "strategy",
      providerId: provider.id,
      providerKind: provider.kind,
      model: "whisper-1",
      purpose: "teach.transcribe",
      status: res.ok ? "ok" : "error",
      costMicros: provider.billing === "free" || !res.ok ? 0 : Math.round(minutes * WHISPER_MICROS_PER_MINUTE),
      latencyMs: Date.now() - started,
      error: res.ok ? null : (body.error?.message ?? `HTTP ${res.status}`).slice(0, 500),
    })
    .catch(() => {});
  if (!res.ok) throw new TeachError(`OpenAI could not read this recording: ${(body.error?.message ?? `HTTP ${res.status}`).slice(0, 200)}`);
  const text = tidy(body.text ?? "");
  if (text.length < 50) throw new TeachError("Aura could not hear any speech in this recording.");
  return text;
}

/* ------------------------------ Entry points ---------------------------- */

/** Reads the text of an uploaded file. `fileName` only supplies the extension hint; the first bytes decide the type. */
export async function extractFromBytes(bytes: Buffer, fileName: string, ctx: ExtractCtx): Promise<Extracted> {
  const ext = path.extname(fileName).slice(1).toLowerCase();
  const kind = sniffKind(bytes, ext);
  let text: string;
  switch (kind) {
    case "pdf":
      text = await pdfToText(bytes);
      break;
    case "zip": {
      const names = openZip(bytes).names;
      if (names.includes("word/document.xml")) text = docxToText(bytes);
      else if (names.includes("META-INF/container.xml")) text = epubToText(bytes);
      else throw new TeachError("Aura reads PDF, EPUB, Word (.docx), text and Markdown files, and audio or video recordings.");
      break;
    }
    case "text":
      text = tidy(decodeBytes(bytes));
      break;
    case "media":
      if (bytes.length > MAX_MEDIA_BYTES) throw new TeachError("Recordings can be up to 25 MB. Upload a shorter or smaller file.");
      text = await transcribe(ctx, bytes, ["mp3", "m4a", "mp4", "webm", "wav"].includes(ext) ? ext : "mp3");
      break;
    default:
      throw new TeachError("Aura reads PDF, EPUB, Word (.docx), text and Markdown files, and audio or video recordings.");
  }
  if (text.length < 50) throw new TeachError("Aura could not find any text in this file.");
  return { text: text.slice(0, MAX_TEXT_CHARS) };
}

/** Reads a public web article (robots.txt respected, private addresses refused). */
export async function extractArticle(url: string, signal?: AbortSignal): Promise<Extracted> {
  let page;
  try {
    page = await fetchPublicPage(url, { signal, maxChars: 400_000 });
  } catch (e) {
    throw new TeachError(`Aura could not open this page: ${(e as Error).message}`);
  }
  if (page.text.length < 300) throw new TeachError("Aura could not find readable text on this page. If it needs a login, copy the text and paste it instead.");
  return { text: page.text, title: page.title || undefined };
}

/* -------------------------------- YouTube ------------------------------- */

/** The video id of a youtube.com / youtu.be link, or null. */
export function youtubeVideoId(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^www\.|^m\./, "").toLowerCase();
  let id: string | null = null;
  if (host === "youtu.be") id = u.pathname.split("/")[1] ?? null;
  else if (host === "youtube.com" || host === "music.youtube.com") {
    const [, kind, second] = u.pathname.split("/");
    id = kind === "watch" ? u.searchParams.get("v") : kind && ["shorts", "embed", "live", "v"].includes(kind) ? (second ?? null) : null;
  }
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

export const isYoutubeUrl = (raw: string): boolean => youtubeVideoId(raw) !== null;

/** Pulls the balanced JSON object that follows `marker` out of a page (string and escape aware). */
export function jsonAfter(html: string, marker: string): unknown {
  const at = html.indexOf(marker);
  if (at < 0) return null;
  const start = html.indexOf("{", at + marker.length);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i]!;
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      try {
        return JSON.parse(html.slice(start, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

export type CaptionTrack = { baseUrl: string; languageCode: string; kind?: string };

export type PlayerResponse = {
  playabilityStatus?: { status?: string };
  videoDetails?: { title?: string };
  captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: CaptionTrack[] } };
};

/** Prefers manual English captions, then automatic English, then any manual track, then any track. */
export function pickCaptionTrack(tracks: CaptionTrack[]): CaptionTrack | null {
  const en = (t: CaptionTrack) => t.languageCode?.toLowerCase().startsWith("en");
  const manual = (t: CaptionTrack) => t.kind !== "asr";
  return tracks.find((t) => en(t) && manual(t)) ?? tracks.find(en) ?? tracks.find(manual) ?? tracks[0] ?? null;
}

/** Converts a timedtext response (json3 or XML) to plain text. */
export function captionsToText(body: string): string {
  const trimmed = body.trim();
  if (trimmed.startsWith("{")) {
    try {
      const data = JSON.parse(trimmed) as { events?: { segs?: { utf8?: string }[] }[] };
      const lines = (data.events ?? []).map((e) => (e.segs ?? []).map((s) => s.utf8 ?? "").join("")).filter((l) => l.trim());
      return tidy(lines.join(" ").replace(/\s+/g, " "));
    } catch {
      return "";
    }
  }
  const lines = [...trimmed.matchAll(/<(?:text|p)\b[^>]*>([\s\S]*?)<\/(?:text|p)>/g)].map((m) => xmlDecode(xmlDecode(m[1]!.replace(/<[^>]*>/g, ""))));
  return tidy(lines.join(" ").replace(/\s+/g, " "));
}

const YT_FAIL = "Aura could not get the captions for this video. Paste the transcript as text instead.";

const INNERTUBE_URL = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";
const INNERTUBE_CLIENT = { clientName: "ANDROID", clientVersion: "20.10.38", androidSdkVersion: 30, hl: "en", gl: "US" };
const MAX_PLAYER_CHARS = 5_000_000;

/**
 * The video's player data from YouTube's app interface (the one its Android app uses). Servers asking for the watch
 * page are often rate-limited (HTTP 429), while this still lists the caption tracks. Fixed host, so no SSRF check.
 */
export async function innertubePlayer(id: string, signal?: AbortSignal): Promise<PlayerResponse | null> {
  try {
    const timeout = AbortSignal.timeout(15_000);
    const res = await fetch(INNERTUBE_URL, {
      method: "POST",
      redirect: "error",
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      headers: { "Content-Type": "application/json", "User-Agent": `com.google.android.youtube/${INNERTUBE_CLIENT.clientVersion} (Linux; U; Android 11) gzip` },
      body: JSON.stringify({ context: { client: INNERTUBE_CLIENT }, videoId: id }),
    });
    if (!res.ok) return null;
    const text = await res.text();
    return text.length > MAX_PLAYER_CHARS ? null : (JSON.parse(text) as PlayerResponse);
  } catch {
    if (signal?.aborted) throw signal.reason;
    return null;
  }
}

async function watchPagePlayer(id: string, signal?: AbortSignal): Promise<PlayerResponse | null> {
  try {
    const page = await safeFetch(`https://www.youtube.com/watch?v=${id}`, {
      signal,
      headers: { "Accept-Language": "en-US,en;q=0.9", Cookie: "CONSENT=YES+1; SOCS=CAI" },
    });
    return jsonAfter(page.text, "ytInitialPlayerResponse") as PlayerResponse | null;
  } catch {
    if (signal?.aborted) throw signal.reason;
    return null;
  }
}

const tracksOf = (p: PlayerResponse | null) => p?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];

/**
 * Transcript of a YouTube video without an API key: finds the caption tracks (app interface first, then the watch
 * page) and fetches the chosen one. Unofficial, so YouTube may block it; the message then asks the owner to paste
 * the transcript.
 */
export async function extractYoutube(url: string, signal?: AbortSignal): Promise<Extracted> {
  const id = youtubeVideoId(url);
  if (!id) throw new TeachError("That does not look like a YouTube video link.");
  try {
    let player = await innertubePlayer(id, signal);
    if (!tracksOf(player).length) player = (await watchPagePlayer(id, signal)) ?? player;
    const track = pickCaptionTrack(tracksOf(player));
    if (!track?.baseUrl) throw new TeachError(YT_FAIL);
    const trackUrl = new URL(track.baseUrl);
    if (trackUrl.protocol !== "https:" || !/(^|\.)youtube\.com$/.test(trackUrl.hostname)) throw new TeachError(YT_FAIL);
    // Keep YouTube's own format (XML): json3 is about three times larger and long talks would pass the 2 MB read limit.
    const cap = await safeFetch(trackUrl.toString(), { signal, accept: "text/xml,application/xml,application/json;q=0.9" });
    const text = captionsToText(cap.text);
    if (text.length < 100) throw new TeachError(YT_FAIL);
    return { text: text.slice(0, MAX_TEXT_CHARS), title: player?.videoDetails?.title };
  } catch (e) {
    if (e instanceof TeachError || signal?.aborted) throw e;
    throw new TeachError(YT_FAIL);
  }
}
