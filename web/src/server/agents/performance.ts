import { and, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db } from "@/db";
import { dailyStats, leads, objectives, organizations, posts, trackedLinks } from "@/db/schema";
import { runAI } from "../ai/gateway";
import { channelConnector, loadConnector, type LoadedConnector } from "../connectors/registry";
import { PermanentError } from "../jobs/worker";
import { addKnowledge, loadOrgProduct, withRun } from "./framework";
import { addDays, aiFallbackNote, isoDate, type AgentInput } from "./util";

const MIN_GROUP_POSTS = 3;
/** Set on a published post the platform no longer has. */
export const REMOVED_NOTE = "No longer on the platform: deleted or removed.";
const MIN_RATIO = 2;

/** Recurring job: reads real engagement numbers for recently published posts. Never invents values. */
export async function collectMetrics(db: Db): Promise<{ checked: number; updated: number; missing: number; errors: number }> {
  const since = addDays(new Date(), -30);
  const rows = await db
    .select({ post: posts, org: organizations })
    .from(posts)
    .innerJoin(organizations, eq(organizations.id, posts.organizationId))
    .where(and(eq(posts.status, "published"), isNotNull(posts.externalId), gte(posts.publishedAt, since), eq(organizations.emergencyStop, false)))
    // Stalest numbers first, so every post is read in turn even when there are more than one run can cover.
    .orderBy(sql`${posts.metricsAt} asc nulls first`)
    .limit(100);

  const cache = new Map<string, LoadedConnector["publishing"] | null>();
  const stats = { checked: 0, updated: 0, missing: 0, errors: 0 };
  for (const { post } of rows) {
    // Read numbers from the account the post went out on; older posts without one use the product's account.
    const key = post.connectorId ? `c${post.connectorId}` : `${post.organizationId}:${post.productId}:${post.channel}`;
    if (!cache.has(key)) {
      const id = post.connectorId ?? (await channelConnector(db, post.organizationId, post.channel, post.productId))?.id;
      const loaded = id ? await loadConnector(db, post.organizationId, id) : null;
      cache.set(key, loaded?.publishing ?? null);
    }
    const connector = cache.get(key);
    // Channels whose reads are closed or billed (LinkedIn, X) are not polled.
    if (!connector || !post.externalId || !connector.capabilities.metrics) continue;
    stats.checked++;
    try {
      const st = await connector.getStatus(post.externalId);
      if (!st.exists) {
        stats.missing++;
        // Remember that the platform no longer has it (deleted or removed): the news Shorts' pace reacts to removals.
        await db
          .update(posts)
          .set({ lastError: REMOVED_NOTE, metricsAt: new Date() })
          .where(and(eq(posts.id, post.id), eq(posts.organizationId, post.organizationId)));
        continue;
      }
      if (st.metrics) {
        await db
          .update(posts)
          .set({ metrics: st.metrics, metricsAt: new Date() })
          .where(and(eq(posts.id, post.id), eq(posts.organizationId, post.organizationId)));
        stats.updated++;
      }
    } catch {
      stats.errors++;
    }
  }
  return stats;
}

type GroupStat = { group: string; posts: number; clicks: number; engagement: number; measuredEngagementPosts: number };

const sumMetrics = (m: Record<string, number> | null): number | null => {
  if (!m) return null;
  const vals = Object.values(m).filter((v) => typeof v === "number" && Number.isFinite(v));
  return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
};

/** Returns a lesson only when every compared group has enough posts and the gap is at least 2x. */
function compare(groups: GroupStat[], metric: "clicks" | "engagement", dimension: string): string | null {
  const usable = groups
    .map((g) => ({ g, n: metric === "clicks" ? g.posts : g.measuredEngagementPosts, avg: (metric === "clicks" ? g.clicks : g.engagement) / Math.max(1, metric === "clicks" ? g.posts : g.measuredEngagementPosts) }))
    .filter((x) => x.n >= MIN_GROUP_POSTS);
  if (usable.length < 2) return null;
  usable.sort((a, b) => b.avg - a.avg);
  const best = usable[0]!;
  const worst = usable[usable.length - 1]!;
  if (best.avg < 1 || best.avg < MIN_RATIO * worst.avg) return null;
  return `${dimension} "${best.g.group}" averaged ${best.avg.toFixed(1)} ${metric === "clicks" ? "link clicks" : "reactions"} per post (${best.n} posts) versus ${worst.avg.toFixed(1)} for "${worst.g.group}" (${worst.n} posts).`;
}

export async function runPerformance(db: Db, input: AgentInput) {
  const ctx = await loadOrgProduct(db, input.organizationId, input.productId);
  if (!ctx) throw new PermanentError("Product not found");
  const { product } = ctx;

  return withRun(
    db,
    { organizationId: input.organizationId, productId: input.productId, cycleId: input.cycleId, jobId: input.jobId, agent: "performance", task: "Measure results and learn" },
    async (run) => {
      const now = new Date();
      const windowDays = Math.max(7, product.cycleDays);
      const since = addDays(now, -windowDays);
      const org = input.organizationId;

      const rows = await db
        .select()
        .from(posts)
        .where(and(eq(posts.organizationId, org), eq(posts.productId, product.id), gte(posts.createdAt, since)))
        .limit(1000);
      const byStatus: Record<string, Record<string, number>> = {};
      for (const p of rows) {
        const c = (byStatus[p.channel] ??= {});
        c[p.status] = (c[p.status] ?? 0) + 1;
      }

      const links = rows.length
        ? await db
            .select({ postId: trackedLinks.postId, clicks: trackedLinks.clicks })
            .from(trackedLinks)
            .where(and(eq(trackedLinks.organizationId, org), eq(trackedLinks.productId, product.id), inArray(trackedLinks.postId, rows.map((r) => r.id))))
        : [];
      const clicksByPost = new Map<number, number>();
      for (const l of links) if (l.postId != null) clicksByPost.set(l.postId, (clicksByPost.get(l.postId) ?? 0) + l.clicks);

      const live = rows.filter((p) => p.status === "published");
      const group = (key: (p: (typeof rows)[number]) => string): GroupStat[] => {
        const map = new Map<string, GroupStat>();
        for (const p of live) {
          const g = map.get(key(p)) ?? { group: key(p), posts: 0, clicks: 0, engagement: 0, measuredEngagementPosts: 0 };
          g.posts++;
          g.clicks += clicksByPost.get(p.id) ?? 0;
          const e = sumMetrics(p.metrics);
          if (e !== null) {
            g.engagement += e;
            g.measuredEngagementPosts++;
          }
          map.set(key(p), g);
        }
        return [...map.values()];
      };
      const byAngle = group((p) => p.angle || "unspecified");
      const byChannel = group((p) => p.channel);

      const daily = await db
        .select({ metric: dailyStats.metric, value: dailyStats.value, day: dailyStats.day })
        .from(dailyStats)
        .where(and(eq(dailyStats.organizationId, org), eq(dailyStats.productId, product.id), gte(dailyStats.day, isoDate(since))));
      const stat = (m: string, from = since) => daily.filter((d) => d.metric === m && d.day >= isoDate(from)).reduce((a, d) => a + d.value, 0);
      const leadRows = await db
        .select({ createdAt: leads.createdAt })
        .from(leads)
        .where(and(eq(leads.organizationId, org), eq(leads.productId, product.id)));
      const leadsIn = (from: Date) => leadRows.filter((l) => l.createdAt >= from).length;

      const totals = {
        landingViews: stat("landing_views"),
        linkClicks: stat("link_clicks"),
        signups: stat("signups"),
        leadsCreated: leadsIn(since),
        postsPublished: live.length,
        postsSimulated: rows.filter((p) => p.status === "simulated").length,
        postsManual: rows.filter((p) => p.status === "manual").length,
        postsFailed: rows.filter((p) => p.status === "failed").length,
        engagement: live.reduce((a, p) => a + (sumMetrics(p.metrics) ?? 0), 0),
        postsWithMetrics: live.filter((p) => sumMetrics(p.metrics) !== null).length,
      };

      const objs = await db
        .select()
        .from(objectives)
        .where(and(eq(objectives.organizationId, org), eq(objectives.productId, product.id), eq(objectives.status, "active")));
      const objectiveProgress = [];
      for (const o of objs) {
        const from = addDays(now, -o.periodDays);
        let value = 0;
        if (o.metric === "leads") value = leadRows.filter((l) => l.createdAt >= from).length;
        else if (o.metric === "landing_views") value = stat("landing_views", from);
        else if (o.metric === "link_clicks") value = stat("link_clicks", from);
        else if (o.metric === "posts_published") {
          const r = await db
            .select({ id: posts.id })
            .from(posts)
            .where(and(eq(posts.organizationId, org), eq(posts.productId, product.id), eq(posts.status, "published"), gte(posts.publishedAt, from)));
          value = r.length;
        } else if (o.metric === "engagement") {
          const r = await db
            .select({ metrics: posts.metrics })
            .from(posts)
            .where(and(eq(posts.organizationId, org), eq(posts.productId, product.id), eq(posts.status, "published"), gte(posts.publishedAt, from)));
          value = r.reduce((a, p) => a + (sumMetrics(p.metrics) ?? 0), 0);
        }
        objectiveProgress.push({ title: o.title, metric: o.metric, target: o.target, periodDays: o.periodDays, value, progressPct: o.target > 0 ? Math.round((value / o.target) * 100) : null });
      }

      // Lessons: only with enough evidence.
      const findings = [
        compare(byAngle, "clicks", "Angle"),
        compare(byAngle, "engagement", "Angle"),
        compare(byChannel, "clicks", "Channel"),
        compare(byChannel, "engagement", "Channel"),
      ].filter((x): x is string => !!x);
      let lessons = 0;
      for (const f of findings) {
        const id = await addKnowledge(db, {
          organizationId: org,
          productId: product.id,
          kind: "lesson",
          title: f.slice(0, 200),
          content: `Measured on ${live.length} published post(s) in the last ${windowDays} days. This is an observed difference, not proof of cause.`,
          status: "assumption",
          confidence: 55,
          createdBy: "agent:performance",
          agentRunId: run.id,
          expiresInDays: 90,
        });
        if (id) lessons++;
      }

      const measured = { windowDays, totals, byChannelStatus: byStatus, byAngle, byChannel, objectives: objectiveProgress };
      let usedAi = false;
      let cost = 0;
      let interpretation = "";
      let aiNote = "";
      if (rows.length > 0) {
        const ai = await runAI(db, {
          organizationId: org,
          productId: product.id,
          agent: "performance",
          purpose: "interpret results",
          system: "You interpret marketing measurements. Use only the numbers given, never invent figures. Say plainly when the evidence is too thin. Keep it under 120 words.",
          prompt: `Measured results (JSON):\n${JSON.stringify(measured)}\n\nGive a short interpretation and one or two suggestions.`,
          maxTokens: 1500,
          temperature: 0.3,
          signal: input.signal,
        });
        cost += ai.costMicros;
        if (ai.ok) {
          usedAi = true;
          interpretation = ai.data.trim();
          await addKnowledge(db, {
            organizationId: org,
            productId: product.id,
            kind: "lesson",
            title: `AI interpretation, ${isoDate(now)}`,
            content: interpretation,
            status: "recommendation",
            confidence: 40,
            createdBy: "agent:performance",
            agentRunId: run.id,
            expiresInDays: 30,
          });
        } else aiNote = aiFallbackNote(ai).replace("used templates", "no interpretation added");
      }

      const objText = objectiveProgress.length
        ? objectiveProgress.map((o) => `${o.title}: ${o.value}/${o.target} (${o.progressPct ?? "n/a"}%)`).join("; ")
        : "no active objectives";
      const summary =
        `MEASURED (last ${windowDays} days): ${totals.postsPublished} published, ${totals.postsSimulated} simulated, ${totals.postsManual} manual, ${totals.postsFailed} failed post(s); ` +
        `${totals.landingViews} landing view(s), ${totals.linkClicks} link click(s), ${totals.leadsCreated} lead(s); ` +
        `engagement ${totals.postsWithMetrics ? totals.engagement : "not collected"}. Objectives: ${objText}. ` +
        (lessons ? `LESSONS: ${lessons} new (enough posts and a 2x gap). ` : "LESSONS: not enough evidence yet (need at least 3 posts per group and a 2x difference). ") +
        (interpretation ? `INTERPRETATION (AI, not measured): ${interpretation}` : aiNote);
      return { summary: summary.trim(), output: { measured, lessons }, usedAi, costMicros: cost };
    },
  );
}
