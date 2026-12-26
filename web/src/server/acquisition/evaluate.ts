import { bannedPhrases } from "../policy";
import { emailWindow } from "../timing";
import { FOLLOW_UP_DAYS, MAX_STEPS } from "./settings";

export const BOUNCE_WINDOW = 50;
export const BOUNCE_LIMIT = 0.05;
/** Fewer sends than this are too few to judge a rate. */
export const BOUNCE_MIN_SAMPLE = 10;

export type OutreachFacts = {
  readinessBlockers: string[];
  suppressed: boolean;
  sentLast24h: number;
  dailyLimit: number;
  step: number;
  /** When the previous step was sent (null for step 1). */
  previousStepSentAt: Date | null;
  /** The business replied or is no longer a prospect. */
  businessReplied: boolean;
  businessActive: boolean;
  country: string;
  blockedCountries: string[];
  /** Outcomes of the most recent sends (newest first, at most 50). */
  recentSends: { bounced: boolean }[];
  subject: string;
  body: string;
  hasUnsubscribeLink: boolean;
  /** Recipient's time zone (from its country, else the product's audience). When set, mail waits for local business hours. */
  timeZone?: string;
};

export type OutreachEvaluation = {
  decision: "allow" | "block" | "defer";
  /** True when the bounce rate means the whole organisation's outreach must be paused. */
  pause: boolean;
  reasons: string[];
};

export function bounceRate(recent: { bounced: boolean }[]): { rate: number; sample: number } {
  const w = recent.slice(0, BOUNCE_WINDOW);
  return { rate: w.length ? w.filter((r) => r.bounced).length / w.length : 0, sample: w.length };
}

/**
 * Pure outreach policy. "block" is final for this message, "defer" means try again later (daily limit,
 * follow-up gap) and "pause" additionally stops all outreach for the organisation.
 */
export function evaluateOutreach(f: OutreachFacts, now = new Date()): OutreachEvaluation {
  const block: string[] = [];
  const defer: string[] = [];
  let pause = false;
  block.push(...f.readinessBlockers.map((b) => `Not ready: ${b}`));
  if (f.suppressed) block.push("The address or its domain is on the suppression list.");
  if (!f.businessActive) block.push("The business is not a verified, qualified prospect any more.");
  if (f.step > MAX_STEPS) block.push(`At most ${MAX_STEPS} messages per business.`);
  if (f.step > 1) {
    if (f.businessReplied) block.push("The business replied, so no follow-up is sent.");
    if (!f.previousStepSentAt) block.push("The previous step was never sent.");
    else if (now.getTime() - f.previousStepSentAt.getTime() < FOLLOW_UP_DAYS * 86_400_000) defer.push(`A follow-up waits ${FOLLOW_UP_DAYS} days after the first message.`);
  }
  if (!f.country) block.push("The recipient's country is unknown. Set it on the business before contacting.");
  else if (f.blockedCountries.includes(f.country.toUpperCase())) block.push(`Outreach to ${f.country.toUpperCase()} is blocked (consent rules).`);
  const { rate, sample } = bounceRate(f.recentSends);
  if (sample >= BOUNCE_MIN_SAMPLE && rate > BOUNCE_LIMIT) {
    pause = true;
    block.push(`Bounce rate ${(rate * 100).toFixed(1)}% over the last ${sample} sends is above ${BOUNCE_LIMIT * 100}%: outreach paused.`);
  }
  if (f.sentLast24h >= f.dailyLimit) defer.push(`The daily limit of ${f.dailyLimit} has been reached.`);
  if (f.timeZone) {
    const w = emailWindow(f.timeZone, now, "outreach");
    if (!w.ok) defer.push(w.reason);
  }
  const banned = bannedPhrases(`${f.subject}\n${f.body}`);
  if (banned.length) block.push(`Blocked wording: ${banned.join(", ")}.`);
  if (!f.hasUnsubscribeLink) block.push("The message has no unsubscribe link.");
  if (f.subject.length > 60) block.push("The subject is longer than 60 characters.");
  if (/^\s*(re|fwd?)\s*:/i.test(f.subject)) block.push("A deceptive subject (Re:/Fwd:) is not allowed.");
  if (block.length) return { decision: "block", pause, reasons: block };
  if (defer.length) return { decision: "defer", pause: false, reasons: defer };
  return { decision: "allow", pause: false, reasons: [] };
}
