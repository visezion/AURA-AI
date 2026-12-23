/** Plain-language explanations for the error codes agent runs report. Unknown codes fall back to a readable form of the code. */
const REASONS: Record<string, string> = {
  gateway_policy_blocked: "No AI brain allowed for this task. Connect one in Settings > Connections.",
  policy_blocked: "A policy blocked this task.",
  emergency_stop: "An emergency stop is active, so nothing was run.",
  quota: "The AI usage allowance has been reached.",
  quota_exceeded: "Your plan limit has been reached.",
  unavailable: "No AI brain was available for this task. Check Settings > Connections.",
  no_provider: "No AI brain is connected yet. Connect one in Settings > Connections.",
  unsupported_capability: "None of your connected AI brains can do this task.",
  rate_limited: "The AI service is rate limited. AURA will try again later.",
  transient: "A temporary AI error occurred. Try again shortly.",
  auth: "The AI provider rejected its credentials. Reconnect it in Settings > Connections.",
  entitlement_disabled: "Your plan does not include this feature.",
  no_knowledge: "The product has no knowledge sources to work from yet.",
};

export function friendlyRunReason(code: string | null | undefined): string | null {
  if (!code) return null;
  const known = REASONS[code];
  if (known) return known;
  const words = code.replace(/[._-]+/g, " ").trim();
  return words ? `${words.charAt(0).toUpperCase()}${words.slice(1)}.` : null;
}

export type NotableRun = { status: string; created_at: string };

/** The run worth showing first: the newest blocked or failed run, otherwise the newest run. Input is newest first. */
export function pickNotableRun<T extends NotableRun>(runs: readonly T[]): T | null {
  if (runs.length === 0) return null;
  return runs.find((r) => r.status === "blocked" || r.status === "failed") ?? runs[0];
}

export type ChipTone = "warn" | "bad" | "good" | "info" | "idle";

export const RUN_CHIP: Record<string, { label: string; tone: ChipTone }> = {
  blocked: { label: "Blocked", tone: "warn" },
  failed: { label: "Failed", tone: "bad" },
  succeeded: { label: "Succeeded", tone: "good" },
  running: { label: "Running", tone: "info" },
  queued: { label: "Queued", tone: "idle" },
  cancelled: { label: "Cancelled", tone: "idle" },
};

const RESEARCH_AGENT = /research|market|competitor|seo|intel/i;
export const isResearchAgent = (key: string) => RESEARCH_AGENT.test(key);

/** Status chip for the Research node, from the newest research run. */
export function researchState(runs: readonly { agent_key: string; status: string }[] | undefined): { label: string; tone: ChipTone } {
  const latest = runs?.find((r) => isResearchAgent(r.agent_key));
  if (!latest) return { label: "Ready", tone: "good" };
  if (latest.status === "blocked") return { label: "Blocked", tone: "warn" };
  if (latest.status === "failed") return { label: "Failed", tone: "bad" };
  if (latest.status === "running" || latest.status === "queued") return { label: "Running", tone: "info" };
  return { label: "Ready", tone: "good" };
}
