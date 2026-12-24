import type { AiOutcome } from "../ai/gateway";
import { z } from "zod";
import { localOnlyLinks } from "../policy";

export type AgentInput = {
  organizationId: number;
  productId: number;
  cycleId?: number | null;
  jobId?: number | null;
  signal?: AbortSignal;
};

/** Lower-cases, unifies quotes and collapses whitespace so quotes can be compared with source text. */
export function norm(s: string): string {
  return s
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

export function publicBase(): string {
  return (process.env.AURA_PUBLIC_URL ?? "http://localhost:3000").replace(/\/+$/, "");
}

/** True when AURA's own links (tracking, landing pages, unsubscribe) can be opened by people on the internet. */
export function isPublicBase(): boolean {
  return localOnlyLinks(publicBase()).length === 0;
}

export const isoDate = (d: Date): string => d.toISOString().slice(0, 10);

export const addDays = (d: Date, days: number): Date => new Date(d.getTime() + days * 86_400_000);

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
}

/** Plain-English reason a deterministic fallback was used. */
export function aiFallbackNote(outcome: Extract<AiOutcome<unknown>, { ok: false }>): string {
  if (outcome.reason === "not_configured") return "No AI model available — used templates.";
  if (outcome.reason === "budget") return `AI budget limit reached (${outcome.message}) — used templates.`;
  if (outcome.reason === "stopped") return "AI is stopped (emergency stop) — used templates.";
  return `The AI call failed (${outcome.message.slice(0, 120)}) — used templates.`;
}

/** True when retrying AI calls in the same run is pointless. */
export function aiIsDown(outcome: Extract<AiOutcome<unknown>, { ok: false }>): boolean {
  return outcome.reason !== "error";
}

/** Shortens text to at most `max` characters, preferring a sentence end, then a word break. */
export function clipText(text: string, max: number): string {
  const s = text.trim();
  if (s.length <= max) return s;
  const head = s.slice(0, max);
  const sentence = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
  if (sentence >= max * 0.5) return head.slice(0, sentence + 1);
  const space = head.lastIndexOf(" ");
  return `${head.slice(0, space > max * 0.5 ? space : max - 1).trimEnd()}…`;
}

/** Model-facing text field: tells the model the limit, and trims a slightly long answer instead of rejecting it. */
export const boundedText = (max: number, min = 1) =>
  z.string().min(min).describe(`At most ${max} characters`).transform((s) => clipText(s, max));

/** Model-facing list: keeps the first `max` items instead of rejecting a longer list. */
export const boundedList = <T extends z.ZodType>(item: T, max: number, min = 0) =>
  z.array(item).min(min).describe(`At most ${max} items`).transform((a) => a.slice(0, max));

export function firstSentences(text: string, max: number): string[] {
  return (text.match(/[^.!?\n]+[.!?]?/g) ?? [])
    .map((s) => s.trim())
    .filter((s) => s.length >= 15)
    .slice(0, max);
}

export function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
