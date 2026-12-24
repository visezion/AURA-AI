import { htmlToText } from "../../safe-fetch";
import { EXCERPT_MAX } from "../types";

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
// International numbers (+44 20 7946 0958) and North-American style (555-123-4567, (555) 123 4567).
const PHONE_INTL = /(?<![\w])\+\d[\d\s().-]{7,}\d/g;
const PHONE_NA = /(?<![\w])\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?![\w])/g;

/** Removes emails and phone numbers from text collected from public sources. */
export function removeContacts(text: string): string {
  return text.replace(EMAIL, "[contact removed]").replace(PHONE_INTL, "[contact removed]").replace(PHONE_NA, "[contact removed]");
}

/** HTML to plain text (verbatim words), contact data removed. */
export function stripHtml(html: string | null | undefined, max = EXCERPT_MAX): string {
  if (!html) return "";
  return removeContacts(htmlToText(html, max * 2)).slice(0, max).trim();
}

/** Plain text trimmed to the excerpt limit, contact data removed. */
export function cleanText(text: string | null | undefined, max = EXCERPT_MAX): string {
  if (!text) return "";
  return removeContacts(text.replace(/\u0000/g, "").replace(/[ \t]+/g, " ").trim()).slice(0, max).trim();
}

export function toDate(v: string | number | null | undefined, unit: "iso" | "seconds" = "iso"): Date | null {
  if (v === null || v === undefined || v === "") return null;
  const d = new Date(unit === "seconds" ? Number(v) * 1000 : v);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

export function firstLine(text: string, max = 100): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

export function envValue(name: string): string {
  return (process.env[name] ?? "").trim();
}
