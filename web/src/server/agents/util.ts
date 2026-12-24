import type { AiOutcome } from "../ai/gateway";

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

export function firstSentences(text: string, max: number): string[] {
  return (text.match(/[^.!?\n]+[.!?]?/g) ?? [])
    .map((s) => s.trim())
    .filter((s) => s.length >= 15)
    .slice(0, max);
}

export function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
