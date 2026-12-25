import { and, asc, eq, gte, inArray, lte } from "drizzle-orm";
import type { Db } from "@/db";
import { connectors, organizations, socialAudience, type Channel, type ConnectorKind } from "@/db/schema";
import { loadConnector } from "../connectors/registry";

/** Connector kinds whose platforms report follower counts for free. */
export const AUDIENCE_KINDS: ConnectorKind[] = ["bluesky", "mastodon", "facebook"];
const KIND_CHANNEL: Partial<Record<ConnectorKind, Channel>> = { bluesky: "bluesky", mastodon: "mastodon", facebook: "facebook" };
/** Re-check an account at most this often (the row for today is updated in place). */
export const AUDIENCE_REFRESH_HOURS = 6;

const today = (now: Date) => now.toISOString().slice(0, 10);

export type AudienceRun = { checked: number; saved: number; skipped: number; errors: string[] };

/**
 * Saves today's follower count for every operational social account that reports one. Read-only towards the
 * platforms. Without organizationId it runs for all organisations (the worker); with it, for one (the owner's button).
 */
export async function collectAudience(db: Db, opts: { organizationId?: number; force?: boolean; now?: Date } = {}): Promise<AudienceRun> {
  const now = opts.now ?? new Date();
  const day = today(now);
  const rows = await db
    .select({ id: connectors.id, organizationId: connectors.organizationId, kind: connectors.kind })
    .from(connectors)
    .innerJoin(organizations, eq(organizations.id, connectors.organizationId))
    .where(
      and(
        inArray(connectors.kind, AUDIENCE_KINDS),
        eq(connectors.status, "operational"),
        eq(organizations.emergencyStop, false),
        opts.organizationId != null ? eq(connectors.organizationId, opts.organizationId) : undefined,
      ),
    );
  const run: AudienceRun = { checked: 0, saved: 0, skipped: 0, errors: [] };
  if (!rows.length) return run;
  const fresh = new Date(now.getTime() - AUDIENCE_REFRESH_HOURS * 3_600_000);
  const recent = opts.force
    ? []
    : await db
        .select({ connectorId: socialAudience.connectorId })
        .from(socialAudience)
        .where(and(inArray(socialAudience.connectorId, rows.map((r) => r.id)), eq(socialAudience.day, day), gte(socialAudience.checkedAt, fresh)));
  const skip = new Set(recent.map((r) => r.connectorId));

  for (const r of rows) {
    if (skip.has(r.id)) {
      run.skipped++;
      continue;
    }
    const channel = KIND_CHANNEL[r.kind];
    const loaded = await loadConnector(db, r.organizationId, r.id);
    const client = loaded?.publishing;
    if (!channel) continue;
    if (!client?.getAudience) {
      run.errors.push(`${r.kind} #${r.id}: the saved credentials could not be read; reconnect the account in Connections.`);
      continue;
    }
    run.checked++;
    try {
      const a = await client.getAudience();
      const values = {
        organizationId: r.organizationId,
        connectorId: r.id,
        channel,
        account: (a.account ?? "").slice(0, 200),
        day,
        followers: Math.max(0, Math.round(a.followers)),
        following: a.following != null ? Math.max(0, Math.round(a.following)) : null,
        posts: a.posts != null ? Math.max(0, Math.round(a.posts)) : null,
        checkedAt: now,
      };
      await db
        .insert(socialAudience)
        .values(values)
        .onConflictDoUpdate({
          target: [socialAudience.connectorId, socialAudience.day],
          set: { followers: values.followers, following: values.following, posts: values.posts, account: values.account, checkedAt: now },
        });
      run.saved++;
    } catch (e) {
      run.errors.push(`${r.kind} #${r.id}: ${(e instanceof Error ? e.message : String(e)).slice(0, 160)}`);
    }
  }
  return run;
}

export type AccountAudience = {
  connectorId: number;
  channel: Channel;
  account: string;
  followers: number;
  following: number | null;
  posts: number | null;
  checkedAt: Date;
  /** Change against the newest snapshot on or before N days ago; null when no snapshot is that old yet. */
  change: (days: number) => number | null;
  /** Days of history behind the numbers. */
  historyDays: number;
};

/** Latest counts and history per account of one organisation, oldest snapshot first. */
export async function audienceSummary(db: Db, organizationId: number, now = new Date()): Promise<AccountAudience[]> {
  const since = new Date(now.getTime() - 400 * 86_400_000).toISOString().slice(0, 10);
  const rows = await db
    .select()
    .from(socialAudience)
    .where(and(eq(socialAudience.organizationId, organizationId), gte(socialAudience.day, since), lte(socialAudience.day, today(now))))
    .orderBy(asc(socialAudience.connectorId), asc(socialAudience.day));
  const by = new Map<number, typeof rows>();
  for (const r of rows) by.set(r.connectorId, [...(by.get(r.connectorId) ?? []), r]);
  const out: AccountAudience[] = [];
  for (const [connectorId, list] of by) {
    const last = list[list.length - 1]!;
    const first = list[0]!;
    out.push({
      connectorId,
      channel: last.channel,
      account: last.account,
      followers: last.followers,
      following: last.following,
      posts: last.posts,
      checkedAt: last.checkedAt,
      historyDays: Math.round((Date.parse(last.day) - Date.parse(first.day)) / 86_400_000),
      change(days: number) {
        const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
        const base = [...list].reverse().find((r) => r.day <= cutoff);
        return base ? last.followers - base.followers : null;
      },
    });
  }
  return out.sort((a, b) => b.followers - a.followers);
}

/** One line per account for reports and the CMO's brief. */
export function audienceLines(list: AccountAudience[], days: number): string[] {
  return list.map((a) => {
    const c = a.change(days);
    const window = days === 1 ? "24 hours" : `${days} days`;
    const delta = c === null ? `change over ${window} not measurable yet (${a.historyDays} day(s) of history)` : `${c >= 0 ? "+" : ""}${c} in ${window}`;
    return `${a.channel} ${a.account || `#${a.connectorId}`}: ${a.followers} followers (${delta})${a.posts != null ? `, ${a.posts} posts on the account` : ""}`;
  });
}

