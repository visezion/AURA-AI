import type { Mode } from "@/db/schema";

/**
 * Deterministic policy engine. Agents propose; this code decides; executors act only on its answer.
 * No model output can change these rules.
 */
export type Decision = "allow" | "needs_approval" | "deny" | "simulate" | "manual";
export type PolicyResult = { decision: Decision; reasons: string[] };

export const EXTERNAL_ACTIONS = ["publish_post", "send_email"] as const;
/** Always need a person, in every mode. Not executable by agents at all. */
export const CONSEQUENTIAL_ACTIONS = ["purchase", "accept_contract", "change_pricing", "disclose_data", "paid_promotion"] as const;

export type ActionType = (typeof EXTERNAL_ACTIONS)[number] | (typeof CONSEQUENTIAL_ACTIONS)[number];

export type OrgState = { mode: Mode; paused: boolean; emergencyStop: boolean };

export type PublishFacts = {
  text: string;
  channel: string;
  /** Is an operational connector available for this channel? */
  connectorOperational: boolean;
  /** Does this channel support automatic publishing at all? */
  channelSupportsApi: boolean;
  /** Recent posts on the same channel for the same product (for duplicate checks). */
  recentTexts: string[];
  postsToday: number;
  dailyLimit: number;
  /** Owner-set monthly limit for this channel already reached (paid channels). */
  monthlyCapReached?: boolean;
  /** Numbers / percentages / claims found in the text that are not backed by verified knowledge. */
  unverifiedClaims: string[];
  maxLength: number;
};

export type EmailFacts = {
  consent: boolean;
  leadStatus: string;
  contactCount: number;
  maxContacts: number;
  lastContactedAt: Date | null;
  minDaysBetween: number;
  connectorOperational: boolean;
  hasUnsubscribeLink: boolean;
};

const BANNED_PATTERNS: [RegExp, string][] = [
  [/\b100\s?%\s*(accurate|accuracy|guarantee|safe|secure|uptime)/i, "Absolute claim (“100% …”)"],
  [/\bguarantee(d|s)?\b/i, "Guarantee language"],
  [/\b(zero|no)\s+data\s+loss\b/i, "“Zero data loss” claim"],
  [/\bnever\s+(lose|fail|breaks?)\b/i, "“Never fails / never lose” claim"],
  [/\b(best|#1|number one|leading)\s+(in the world|on the market|solution)\b/i, "Unprovable superlative"],
  [/\b(trusted|used)\s+by\s+(thousands|millions|hundreds)\b/i, "Unverified customer count"],
  [/\bact now\b|\blimited time\b|\bonly today\b/i, "Pressure tactic"],
];

export function bannedPhrases(text: string): string[] {
  return BANNED_PATTERNS.filter(([re]) => re.test(text)).map(([, label]) => label);
}

/** Word-shingle Jaccard similarity, 0–1. */
export function similarity(a: string, b: string): number {
  const shingles = (s: string) => {
    const words = s.toLowerCase().replace(/https?:\/\/\S+/g, "").match(/[a-z0-9']+/g) ?? [];
    const set = new Set<string>();
    for (let i = 0; i < words.length - 2; i++) set.add(words.slice(i, i + 3).join(" "));
    if (set.size === 0) words.forEach((w) => set.add(w));
    return set;
  };
  const A = shingles(a);
  const B = shingles(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const s of A) if (B.has(s)) inter++;
  return inter / (A.size + B.size - inter);
}

/** Numbers, percentages and money amounts mentioned in a text (candidates for unverified claims). */
export function extractNumericClaims(text: string): string[] {
  const withoutUrls = text.replace(/https?:\/\/\S+/g, "");
  return [...new Set(withoutUrls.match(/(?:[$€£]\s?\d[\d,.]*\s?[kKmM]?|\d[\d,.]*\s?(?:%|percent|x\b|times\b|users|customers|companies|downloads|stars))/g) ?? [])];
}

const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|\[::1\]|[^/]*\.(local|internal|lan))$/i;

/** Links in a text that only work on this computer or private network (useless to real readers). */
export function localOnlyLinks(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/https?:\/\/([^\s/:?#]+|\[[^\]]+\])[^\s]*/gi)) {
    if (LOCAL_HOST.test(m[1]!)) out.push(m[0]);
  }
  return out;
}

function stateGate(org: OrgState, reasons: string[]): Decision | null {
  if (org.emergencyStop) {
    reasons.push("Emergency stop is on.");
    return "deny";
  }
  if (org.paused) {
    reasons.push("AURA is paused.");
    return "deny";
  }
  return null;
}

/** Applies the operating mode once every content and channel check has passed. */
function modeGate(org: OrgState, reasons: string[], hardProblems: boolean, softProblems: boolean): Decision {
  if (hardProblems) return "deny";
  if (org.mode === "safe_test") {
    reasons.push("Safe testing mode: the action is recorded as simulated and nothing is sent.");
    return "simulate";
  }
  if (org.mode === "manual") {
    reasons.push("Manual mode: AURA prepared this; a person performs it.");
    return "manual";
  }
  if (org.mode === "assisted" || softProblems) {
    if (org.mode === "assisted") reasons.push("Assisted mode: waiting for approval.");
    return "needs_approval";
  }
  reasons.push("Autonomous mode: all checks passed.");
  return "allow";
}

export function evaluatePublish(org: OrgState, f: PublishFacts): PolicyResult {
  const reasons: string[] = [];
  const gate = stateGate(org, reasons);
  if (gate) return { decision: gate, reasons };

  let hard = false;
  let soft = false;
  const text = f.text.trim();
  if (!text) {
    reasons.push("The post is empty.");
    hard = true;
  }
  if (text.length > f.maxLength) {
    reasons.push(`Too long for this channel (${text.length}/${f.maxLength} characters).`);
    hard = true;
  }
  const banned = bannedPhrases(text);
  if (banned.length) {
    reasons.push(`Blocked wording: ${banned.join(", ")}.`);
    hard = true;
  }
  const dup = f.recentTexts.find((r) => similarity(r, text) >= 0.6);
  if (dup) {
    reasons.push("Too similar to a recent post on this channel.");
    hard = true;
  }
  if (f.monthlyCapReached) {
    reasons.push("Monthly limit you set for this channel is reached.");
    hard = true;
  }
  if (f.postsToday >= f.dailyLimit) {
    reasons.push(`Daily limit for this channel reached (${f.dailyLimit}).`);
    hard = true;
  }
  if (f.unverifiedClaims.length) {
    reasons.push(`Contains figures not found in verified product facts: ${f.unverifiedClaims.slice(0, 5).join(", ")}.`);
    soft = true;
  }
  const local = org.mode === "safe_test" ? [] : localOnlyLinks(text);
  if (local.length) {
    reasons.push(`Contains a link that only works on this computer (${local[0]}). Set AURA_PUBLIC_URL to AURA's public address, or use the product's own link.`);
    hard = true;
  }

  if (!hard && org.mode !== "safe_test") {
    if (!f.channelSupportsApi) {
      reasons.push("This channel has no supported publishing integration; it must be posted by hand.");
      return { decision: "manual", reasons };
    }
    if (!f.connectorOperational) {
      reasons.push("No working connection for this channel. Connect it in Connections.");
      return { decision: "manual", reasons };
    }
  }
  return { decision: modeGate(org, reasons, hard, soft), reasons };
}

export function evaluateEmail(org: OrgState, f: EmailFacts, now = new Date()): PolicyResult {
  const reasons: string[] = [];
  const gate = stateGate(org, reasons);
  if (gate) return { decision: gate, reasons };

  let hard = false;
  if (!f.consent) {
    reasons.push("This person has not agreed to receive emails.");
    hard = true;
  }
  if (["unsubscribed", "disqualified", "converted"].includes(f.leadStatus)) {
    reasons.push(`Lead status is “${f.leadStatus}”.`);
    hard = true;
  }
  if (f.contactCount >= f.maxContacts) {
    reasons.push(`Already contacted ${f.contactCount} time(s); the limit is ${f.maxContacts}.`);
    hard = true;
  }
  if (f.lastContactedAt && now.getTime() - f.lastContactedAt.getTime() < f.minDaysBetween * 86_400_000) {
    reasons.push(`Contacted less than ${f.minDaysBetween} days ago.`);
    hard = true;
  }
  if (!f.hasUnsubscribeLink) {
    reasons.push("The message has no unsubscribe link.");
    hard = true;
  }
  if (!hard && org.mode !== "safe_test" && !f.connectorOperational) {
    reasons.push("No working email connection. Connect SMTP in Connections.");
    return { decision: "manual", reasons };
  }
  return { decision: modeGate(org, reasons, hard, false), reasons };
}

/** Purchases, contracts, pricing changes, data disclosure and paid promotion always need a person. */
export function evaluateConsequential(org: OrgState, type: string): PolicyResult {
  const reasons: string[] = [];
  const gate = stateGate(org, reasons);
  if (gate) return { decision: gate, reasons };
  reasons.push(`“${type}” always needs explicit approval and is never done automatically.`);
  return { decision: "needs_approval", reasons };
}

export const CHANNEL_RULES: Record<string, { maxLength: number; dailyLimit: number }> = {
  x: { maxLength: 280, dailyLimit: 5 },
  linkedin: { maxLength: 3000, dailyLimit: 2 },
  instagram: { maxLength: 2200, dailyLimit: 3 },
  facebook: { maxLength: 5000, dailyLimit: 3 },
  mastodon: { maxLength: 500, dailyLimit: 6 },
  bluesky: { maxLength: 300, dailyLimit: 6 },
  email: { maxLength: 20000, dailyLimit: 1 },
  blog: { maxLength: 40000, dailyLimit: 2 },
};
