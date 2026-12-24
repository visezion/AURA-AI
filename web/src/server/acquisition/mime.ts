import { htmlToText } from "../safe-fetch";

export type ParsedMail = {
  headers: Record<string, string>;
  /** Plain-text body (html converted when there is no text part). */
  text: string;
  /** True when the message contains a multipart/report with delivery-status (a DSN). */
  isDsn: boolean;
  /** Final-Recipient / Original-Recipient addresses of a DSN. */
  failedRecipients: string[];
};

function decodeBytes(buf: Buffer, charset: string): string {
  try {
    return new TextDecoder(charset || "utf-8", { fatal: false }).decode(buf);
  } catch {
    return buf.toString("utf8");
  }
}

function splitHeaderBody(raw: string): [string, string] {
  const m = /\r?\n\r?\n/.exec(raw);
  return m ? [raw.slice(0, m.index), raw.slice(m.index + m[0].length)] : [raw, ""];
}

function parseHeaders(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  const unfolded = block.replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    if (!(k in out)) out[k] = line.slice(i + 1).trim();
  }
  return out;
}

/** RFC 2047 encoded words in a header value. */
export function decodeMimeWords(v: string): string {
  return v.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_, cs: string, enc: string, data: string) => {
    try {
      const buf = enc.toLowerCase() === "b" ? Buffer.from(data, "base64") : Buffer.from(data.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16))), "latin1");
      return decodeBytes(buf, cs);
    } catch {
      return data;
    }
  });
}

function decodeBody(body: string, encoding: string, charset: string): string {
  const e = encoding.toLowerCase();
  if (e === "base64") return decodeBytes(Buffer.from(body.replace(/\s+/g, ""), "base64"), charset);
  if (e === "quoted-printable") {
    const bytes = body.replace(/=\r?\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
    return decodeBytes(Buffer.from(bytes, "latin1"), charset);
  }
  return body;
}

const param = (header: string, name: string) => new RegExp(`${name}\\s*=\\s*"?([^";\\s]+)"?`, "i").exec(header)?.[1] ?? "";

type Part = { type: string; text: string };

function collect(raw: string, parts: Part[], depth = 0): void {
  if (depth > 5 || parts.length > 20) return;
  const [hb, body] = splitHeaderBody(raw);
  const h = parseHeaders(hb);
  const ct = (h["content-type"] ?? "text/plain").toLowerCase();
  const type = ct.split(";")[0]!.trim();
  if (type.startsWith("multipart/")) {
    const boundary = param(h["content-type"] ?? "", "boundary");
    if (!boundary) return;
    for (const seg of body.split(`--${boundary}`).slice(1)) {
      if (seg.startsWith("--")) break;
      collect(seg.replace(/^\r?\n/, ""), parts, depth + 1);
    }
    return;
  }
  if (type === "text/plain" || type === "text/html" || type === "message/delivery-status") {
    parts.push({ type, text: decodeBody(body, h["content-transfer-encoding"] ?? "", param(h["content-type"] ?? "", "charset")) });
  }
}

/** Minimal, defensive MIME reader for reply handling (headers, text body, DSN recipients). */
export function parseMail(source: string): ParsedMail {
  const [hb] = splitHeaderBody(source);
  const headers = parseHeaders(hb);
  const parts: Part[] = [];
  collect(source, parts);
  const plain = parts.find((p) => p.type === "text/plain");
  const html = parts.find((p) => p.type === "text/html");
  const text = plain ? plain.text : html ? htmlToText(html.text, 20000) : "";
  const dsn = parts.find((p) => p.type === "message/delivery-status");
  const isDsn = !!dsn || /multipart\/report/i.test(headers["content-type"] ?? "");
  const failed = new Set<string>();
  for (const src of [dsn?.text ?? "", headers["x-failed-recipients"] ?? ""]) {
    for (const m of src.matchAll(/(?:final|original)-recipient:\s*(?:rfc822;\s*)?<?([^\s<>;]+@[^\s<>;]+)>?/gi)) failed.add(m[1]!.toLowerCase());
    if (src === headers["x-failed-recipients"]) for (const a of src.split(/[,;\s]+/)) if (a.includes("@")) failed.add(a.toLowerCase());
  }
  return { headers, text, isDsn, failedRecipients: [...failed] };
}

/** Removes quoted history and signatures' reply headers, keeping only what the person newly wrote. */
export function stripQuoted(text: string): string {
  const lines = text.replace(/\r/g, "").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (/^\s*>/.test(l)) continue;
    if (/^\s*-{2,}\s*original message\s*-{2,}/i.test(l) || /^\s*_{5,}\s*$/.test(l)) break;
    if (/^\s*on .{5,200}(wrote|schrieb|a écrit|escribió):\s*$/i.test(l) || (/^\s*on .{5,200},?\s*$/i.test(l) && /wrote:\s*$/i.test(lines[i + 1] ?? ""))) break;
    if (/^\s*from:\s.+/i.test(l) && /^\s*(sent|date):/i.test(lines[i + 1] ?? "")) break;
    out.push(l);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
