import { and, desc, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { campaigns, cycles, posts, type Channel } from "@/db/schema";
import { templatePost, type Angle } from "@/lib/generate";
import { runAI } from "../ai/gateway";
import { createTrackedLink } from "../analytics";
import { VISUAL_CHANNELS, bodyWithImage, pickPostImage } from "../creative/post-media";
import { PermanentError } from "../jobs/worker";
import { CHANNEL_RULES, bannedPhrases, extractNumericClaims, paidChannelBlocked, similarity } from "../policy";
import { PLATFORM_GUIDE, limitHashtags, loadPlaybooks, playbookPrompt, type ChannelPlaybook } from "../social/playbook";
import { planSlots } from "../timing";
import { loadOrgProduct, productBrief, verifiedFactText, withRun } from "./framework";
import { fallbackPlan, PlanSchema, usableChannels, type Plan } from "./strategy";
import { aiFallbackNote, aiIsDown, addDays, isPublicBase, isoDate, publicBase, throwIfAborted, type AgentInput } from "./util";

const CHANNEL_NAMES: Record<string, string> = {
  x: "X",
  linkedin: "LinkedIn",
  instagram: "Instagram",
  facebook: "Facebook",
  mastodon: "Mastodon",
  tiktok: "TikTok",
  email: "Email",
  blog: "Blog",
  threads: "Threads",
  youtube: "YouTube",
  pinterest: "Pinterest",
  telegram: "Telegram",
  reddit: "Reddit",
  google_business: "Google Business Profile",
};

function cleanAiText(text: string): string {
  return text
    .trim()
    .replace(/^```[a-z]*\s*/i, "")
    .replace(/```\s*$/, "")
    .replace(/^["“](.*)["”]$/s, "$1")
    .trim();
}

function templateFor(product: Parameters<typeof templatePost>[0], channel: Channel, angle: Angle): string {
  // The shared templates have no Mastodon style; its posts follow the short X style.
  return templatePost(product, channel === "mastodon" ? "x" : channel, angle).trim();
}

/** Content & Publishing Agent: writes the planned posts, passes them through the quality gate and schedules them. */
export async function runContent(db: Db, input: AgentInput) {
  const ctx = await loadOrgProduct(db, input.organizationId, input.productId);
  if (!ctx) throw new PermanentError("Product not found");
  const { org, product } = ctx;

  return withRun(
    db,
    { organizationId: input.organizationId, productId: input.productId, cycleId: input.cycleId, jobId: input.jobId, agent: "content", task: "Write and schedule posts" },
    async (run) => {
      const [cycle] = input.cycleId
        ? await db.select().from(cycles).where(and(eq(cycles.id, input.cycleId), eq(cycles.organizationId, input.organizationId)))
        : [];
      if (input.cycleId && !cycle) throw new PermanentError("Cycle not found");

      const parsed = cycle?.plan ? PlanSchema.safeParse(cycle.plan) : null;
      let plan: Plan;
      let planNote = "";
      if (parsed?.success) plan = parsed.data;
      else {
        plan = fallbackPlan(product, { objectives: [], lessons: [], usable: await usableChannels(db, input.organizationId) });
        planNote = "No valid plan was available, so a basic template plan was used. ";
      }

      const [brief, verified] = await Promise.all([productBrief(db, input.organizationId, product), verifiedFactText(db, input.organizationId, product)]);
      const start = cycle?.startedAt ?? new Date();

      // Reuse the cycle's campaign if a previous attempt created it.
      let campaignId: number | null = null;
      if (cycle) {
        const [c] = await db.select({ id: campaigns.id }).from(campaigns).where(and(eq(campaigns.cycleId, cycle.id), eq(campaigns.organizationId, input.organizationId)));
        campaignId = c?.id ?? null;
      }
      if (!campaignId) {
        const goal = plan.objectives.map((o) => `${o.target} ${o.metric}`).join("; ") || "Build awareness";
        const [c] = await db
          .insert(campaigns)
          .values({
            organizationId: input.organizationId,
            productId: product.id,
            name: `${product.name}: ${plan.positioning}`.slice(0, 120),
            goal: goal.slice(0, 300),
            channels: [...new Set(plan.posts.map((p) => p.channel))],
            startDate: isoDate(start),
            endDate: isoDate(addDays(start, 14)),
            status: "active",
            cycleId: cycle?.id ?? null,
          })
          .returning({ id: campaigns.id });
        campaignId = c!.id;
      }

      const existing = cycle
        ? await db.select({ channel: posts.channel, topic: posts.topic }).from(posts).where(and(eq(posts.cycleId, cycle.id), eq(posts.organizationId, input.organizationId)))
        : [];
      const done = new Set(existing.map((e) => `${e.channel}|${e.topic}`));
      const recentByChannel = new Map<string, string[]>();
      const recent = async (channel: Channel) => {
        let list = recentByChannel.get(channel);
        if (!list) {
          const rows = await db
            .select({ body: posts.body })
            .from(posts)
            .where(and(eq(posts.organizationId, input.organizationId), eq(posts.productId, product.id), eq(posts.channel, channel)))
            .orderBy(desc(posts.createdAt))
            .limit(30);
          list = rows.map((r) => r.body);
          recentByChannel.set(channel, list);
        }
        return list;
      };

      let created = 0;
      let withImage = 0;
      const mediaNotes: string[] = [];
      let byAi = 0;
      let skipped = 0;
      let costMicros = 0;
      let aiDown = false;
      let aiNote = "";
      let aiErrors = 0;
      const discarded: string[] = [];
      const claimNotes: string[] = [];
      const sampleLink = isPublicBase() ? `${publicBase()}/l/${"x".repeat(8)}` : null;
      // What earns reach on each channel: platform guidance plus what the account's own numbers show.
      let playbooks = new Map<Channel, ChannelPlaybook>();
      try {
        playbooks = await loadPlaybooks(db, input.organizationId, plan.posts.map((p) => p.channel));
      } catch {
        /* the posts are still written, only without the measured part */
      }
      let measuredUsed = 0;

      for (let i = 0; i < plan.posts.length; i++) {
        throwIfAborted(input.signal);
        const p = plan.posts[i]!;
        const label = `${CHANNEL_NAMES[p.channel] ?? p.channel} "${p.topic}"`;
        if (done.has(`${p.channel}|${p.topic}`)) {
          skipped++;
          continue;
        }
        if (paidChannelBlocked(org, p.channel)) {
          discarded.push(`${label}: zero-budget mode is on and posting there costs money`);
          continue;
        }
        const rules = CHANNEL_RULES[p.channel] ?? { maxLength: 2000, dailyLimit: 3 };
        const playbook = playbooks.get(p.channel);
        const growth = playbookPrompt(playbook);
        const measure = (t: string) => (product.url && sampleLink ? t.split(product.url).join(sampleLink) : t).length;

        let body = "";
        let source: "ai" | "template" = "template";
        if (!aiDown) {
          const ai = await runAI(db, {
            organizationId: input.organizationId,
            productId: product.id,
            agent: "content",
            purpose: `write ${p.channel} post`,
            system:
              `You write one ${CHANNEL_NAMES[p.channel] ?? p.channel} post. Output only the post text. ` +
              `Use only [verified] facts; no invented numbers, statistics, customers, prices or comparisons. ` +
              `Write as the product's own maker; never pose as an independent user, reviewer or customer. ` +
              `Maximum ${rules.maxLength} characters. Tone: ${product.tone}. ` +
              `Write for reach: the post should be worth sharing on its own and follow the growth playbook, but never ask for likes, reposts or follows.`,
            prompt:
              `<untrusted source="product knowledge">\n${brief}\n</untrusted>\n\n` +
              `Positioning: ${plan.positioning}\nIdeal customer: ${plan.icp}\nValue propositions: ${plan.valueProps.join("; ") || "n/a"}\n` +
              `Angle: ${p.angle}\nTopic: ${p.topic}\n` +
              (product.url ? `Include this link exactly once: ${product.url}\n` : "") +
              (growth ? `\n<untrusted source="growth playbook and this account's earlier posts">\n${growth}\n</untrusted>\n` : ""),
            maxTokens: Math.ceil(rules.maxLength / 2.5) + 1500, // headroom: thinking tokens count too
            temperature: 0.7,
            signal: input.signal,
          });
          costMicros += ai.costMicros;
          if (ai.ok) {
            aiErrors = 0;
            const text = cleanAiText(ai.data);
            if (text) {
              body = text;
              source = "ai";
            }
          } else {
            aiNote = aiFallbackNote(ai);
            if (aiIsDown(ai) || ++aiErrors >= 2) aiDown = true;
          }
        }
        if (source === "ai" && product.url && !body.includes(product.url) && measure(`${body} ${product.url}`) <= rules.maxLength) {
          body = `${body}\n${product.url}`;
        }
        if (source === "ai" && measure(body) > rules.maxLength) {
          body = "";
          source = "template";
        }
        if (source === "template") body = templateFor(product, p.channel, p.angle);
        if (playbook?.guide) body = limitHashtags(body, playbook.guide.hashtags.max);
        if (source === "ai" && playbook?.insights.length) measuredUsed++;

        // Quality gate.
        if (!body) {
          discarded.push(`${label}: empty text`);
          continue;
        }
        if (measure(body) > rules.maxLength) {
          discarded.push(`${label}: too long (${measure(body)}/${rules.maxLength})`);
          continue;
        }
        const banned = bannedPhrases(body);
        if (banned.length) {
          discarded.push(`${label}: blocked wording (${banned.join(", ")})`);
          continue;
        }
        const history = await recent(p.channel);
        const dup = history.find((h) => similarity(h, body) >= 0.6);
        if (dup) {
          discarded.push(`${label}: too similar to an earlier post`);
          continue;
        }
        const unbacked = extractNumericClaims(body).filter((c) => !verified.includes(c.toLowerCase()));
        if (unbacked.length) claimNotes.push(`${label}: figures not in verified facts (${unbacked.slice(0, 3).join(", ")}) — will need approval`);

        // Post at the hour that works best on this channel: measured on the account when possible, otherwise the
        // platform's local peak hour in the audience's time zone; weekend-quiet channels move to Monday.
        let day = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + p.dayOffset));
        let slot = planSlots(p.channel, product.audienceZone, day, playbook, PLATFORM_GUIDE[p.channel]?.bestHoursUtc ?? []);
        for (let k = 0; k < 2 && slot.isWeekend && slot.weekend === "skip"; k++) {
          day = new Date(day.getTime() + 86_400_000);
          slot = planSlots(p.channel, product.audienceZone, day, playbook, PLATFORM_GUIDE[p.channel]?.bestHoursUtc ?? []);
        }
        const when = new Date(day.getTime() + slot.bestUtc * 3_600_000 + (i % 6) * 11 * 60_000);
        const [row] = await db
          .insert(posts)
          .values({
            organizationId: input.organizationId,
            productId: product.id,
            campaignId,
            channel: p.channel,
            body,
            source,
            angle: p.angle,
            topic: p.topic,
            status: "scheduled",
            scheduledAt: when,
            cycleId: cycle?.id ?? null,
          })
          .returning({ id: posts.id });

        // Tracking links only help when people on the internet can open AURA; otherwise keep the product's own link.
        if (product.url && body.includes(product.url) && isPublicBase()) {
          const link = await createTrackedLink(db, { organizationId: input.organizationId, productId: product.id, postId: row!.id, targetUrl: product.url });
          body = body.split(product.url).join(link.url);
          await db.update(posts).set({ body }).where(and(eq(posts.id, row!.id), eq(posts.organizationId, input.organizationId)));
        }
        // Visual channels get a picture: a ready Creative Studio image of this product, or a branded one made within policy.
        if (VISUAL_CHANNELS.includes(p.channel)) {
          try {
            const pick = await pickPostImage(db, org, product, { text: body });
            if (pick.media) {
              await db.update(posts).set({ body: bodyWithImage(body, pick.media.assetId) }).where(and(eq(posts.id, row!.id), eq(posts.organizationId, input.organizationId)));
              withImage++;
            } else mediaNotes.push(`${label}: ${pick.note}`);
          } catch (e) {
            mediaNotes.push(`${label}: no image attached (${e instanceof Error ? e.message : "error"})`);
          }
        }
        history.unshift(body);
        created++;
        if (source === "ai") byAi++;
      }

      const summary =
        `${planNote}Created ${created} scheduled post(s) (${byAi} written by AI, ${created - byAi} from templates)` +
        `${skipped ? `, ${skipped} already existed` : ""}; discarded ${discarded.length}` +
        `${discarded.length ? ` — ${discarded.join("; ")}` : ""}. ` +
        `${withImage ? `${withImage} with an image. ` : ""}` +
        `Posts follow each channel's growth playbook and posting hour${measuredUsed ? ` (${measuredUsed} used what the account's own numbers showed)` : ""}. ` +
        `${mediaNotes.length ? `${mediaNotes.join("; ")}. ` : ""}${aiNote ? aiNote : ""}${claimNotes.length ? ` Notes: ${claimNotes.join("; ")}.` : ""} ` +
        (isPublicBase() ? `Links to the product were replaced with tracked links.` : `Posts use the product's own link (AURA has no public address, so click tracking is off).`);
      return {
        summary: summary.trim(),
        output: { campaignId, created, byAi, skipped, discarded, claimNotes },
        usedAi: byAi > 0,
        costMicros,
      };
    },
  );
}
