import { ApiError, errorMessage } from "../../api/client";
import type { ContentChannel, ContentFormat, ContentStatus } from "../../api/types";

/** Counts user-perceived characters (graphemes) when Intl.Segmenter is available. */
export function graphemeCount(text: string): number {
  const Seg = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => { segment(s: string): Iterable<unknown> } }).Segmenter;
  if (Seg) {
    let n = 0;
    for (const _ of new Seg(undefined, { granularity: "grapheme" }).segment(text)) { void _; n++; }
    return n;
  }
  return Array.from(text).length;
}

type Limit = { max: number; unit: "graphemes" | "characters"; count: (t: string) => number };
const LIMITS: Partial<Record<ContentChannel, Limit>> = {
  bluesky: { max: 300, unit: "graphemes", count: graphemeCount },
  mastodon: { max: 500, unit: "characters", count: (t) => Array.from(t).length },
};

export function channelLimit(channel: ContentChannel): Limit | null {
  return LIMITS[channel] ?? null;
}

export type Counter = { used: number; max: number; over: boolean; near: boolean; unit: string } | null;
export function counterFor(channel: ContentChannel, text: string): Counter {
  const limit = channelLimit(channel);
  if (!limit) return null;
  const used = limit.count(text);
  return { used, max: limit.max, over: used > limit.max, near: used > limit.max * 0.9 && used <= limit.max, unit: limit.unit };
}

export const STATUS_LABEL: Record<ContentStatus, string> = {
  draft: "Draft", in_review: "In review", approved: "Approved", rejected: "Rejected", scheduled: "Scheduled", published: "Published", archived: "Archived",
};
export const STATUS_TONE: Record<ContentStatus, "neutral" | "success" | "warning" | "danger" | "info"> = {
  draft: "neutral", in_review: "info", approved: "success", rejected: "danger", scheduled: "info", published: "success", archived: "neutral",
};

export type ContentAction = "edit" | "submit" | "approve" | "reject" | "archive" | "schedule";

const EDITABLE: ContentStatus[] = ["draft", "in_review", "approved", "rejected"];
/** Statuses where saving an edit moves the asset back to review (every editable status except draft/rejected is already past it). */
export const editReturnsToReview = (status: ContentStatus) => status === "in_review" || status === "approved";

const REVIEWERS = ["owner", "admin", "operator"];
export const canReview = (role: string) => REVIEWERS.includes(role);
export const canWriteContent = (role: string) => role !== "viewer";

/** Which actions the UI offers for a status and role. The server remains the authority. */
export function availableActions(status: ContentStatus, role: string): ContentAction[] {
  if (!canWriteContent(role)) return [];
  const out: ContentAction[] = [];
  // Backend EDITABLE = draft, in_review, approved, rejected. An edit creates a new version and returns the asset to review.
  if (EDITABLE.includes(status)) out.push("edit");
  if (status === "draft" || status === "rejected") out.push("submit");
  if (status === "in_review" && canReview(role)) out.push("approve", "reject");
  if (status === "approved" && canReview(role)) out.push("schedule");
  if (status !== "archived" && status !== "published" && status !== "scheduled") out.push("archive");
  return out;
}

export type DiffLine = { kind: "same" | "add" | "remove"; text: string };
/** Line-level diff (LCS) of old vs new. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push({ kind: "same", text: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ kind: "remove", text: a[i++] });
    else out.push({ kind: "add", text: b[j++] });
  }
  while (i < a.length) out.push({ kind: "remove", text: a[i++] });
  while (j < b.length) out.push({ kind: "add", text: b[j++] });
  return out;
}

/** Converts a datetime-local value (local time) to a UTC ISO string; null when invalid. */
export function localToUtcIso(value: string): string | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Valid formats per channel; mirrors backend valid_channel_format. */
export function formatsForChannel(channel: ContentChannel): ContentFormat[] {
  if (channel === "mastodon" || channel === "bluesky") return ["post", "thread"];
  if (channel === "email") return ["newsletter", "post"];
  if (channel === "blog") return ["article", "post"];
  return ["post", "thread", "article", "newsletter"];
}

/** Human message for a blocked agent run's error_code. */
export function runCodeMessage(code: string | null | undefined): string {
  if (!code) return "Generation was blocked by policy, a plan limit or an emergency stop.";
  return `Generation was blocked: ${errorMessage(new ApiError(409, code))}`;
}

export const isTerminalRun = (status: string) => ["succeeded", "failed", "blocked", "cancelled"].includes(status);
/** Poll delay: 2s, backing off by 1.25x to a cap of 10s. */
export function pollDelay(attempt: number): number {
  return Math.min(10_000, Math.round(2000 * Math.pow(1.25, attempt)));
}
