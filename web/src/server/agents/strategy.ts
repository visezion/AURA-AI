import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db";
import { CHANNELS, OBJECTIVE_METRICS, connectors, cycles, objectives, type Channel, type Product } from "@/db/schema";
import { ANGLES, type Angle } from "@/lib/generate";
import { runAI } from "../ai/gateway";
import { CHANNEL_KINDS, CONNECTOR_CATALOG } from "../connectors/registry";
import { PermanentError } from "../jobs/worker";
import { growthContext } from "../intel/context";
import { addKnowledge, findKnowledge, loadOrgProduct, productBrief, withRun } from "./framework";
import { aiFallbackNote, boundedList, boundedText, firstSentences, type AgentInput } from "./util";

export const PlanSchema = z.object({
  icp: boundedText(600),
  positioning: boundedText(400),
  valueProps: boundedList(boundedText(200, 0), 5),
  channels: boundedList(z.object({ channel: z.enum(CHANNELS), why: boundedText(300, 0) }), 7, 1),
  objectives: boundedList(z.object({ metric: z.enum(OBJECTIVE_METRICS), target: z.number().int().min(0), why: boundedText(300, 0) }), 5),
  posts: boundedList(
    z.object({
      channel: z.enum(CHANNELS),
      angle: z.enum(ANGLES),
      topic: boundedText(200),
      dayOffset: z.number().int().min(0).max(13),
    }),
    30,
    1,
  ),
  lessonsApplied: boundedList(boundedText(300, 0), 10),
});
export type Plan = z.infer<typeof PlanSchema>;

export type UsableChannel = { channel: Channel; automated: boolean; note: string };

/** Channels AURA can use: connected Mastodon/SMTP are automated, everything else in the catalog is manual. */
export async function usableChannels(db: Db, organizationId: number): Promise<UsableChannel[]> {
  const rows = await db
    .select({ kind: connectors.kind })
    .from(connectors)
    .where(and(eq(connectors.organizationId, organizationId), eq(connectors.status, "operational")));
  const kinds = new Set(rows.map((r) => r.kind));
  const out: UsableChannel[] = [];
  for (const entry of CONNECTOR_CATALOG) {
    if (!(CHANNELS as readonly string[]).includes(entry.channel)) continue;
    const channel = entry.channel as Channel;
    const connected = (CHANNEL_KINDS[channel] ?? []).some((k) => kinds.has(k));
    out.push({ channel, automated: connected, note: connected ? "connected, publishes automatically" : "manual: AURA drafts, a person posts" });
  }
  return out;
}

/** Channels that need a video or picture on every post; the daily cadence fills them, campaign text posts never go there. */
const MEDIA_ONLY: Channel[] = ["tiktok", "youtube", "instagram", "pinterest"];

/** Channels used for social posts (media-only channels never get automatic text posts): connected automated ones first (weighted), then manual defaults. */
export function postChannelPool(usable: UsableChannel[]): Channel[] {
  const automated = usable.filter((u) => u.automated && u.channel !== "email" && !MEDIA_ONLY.includes(u.channel)).map((u) => u.channel);
  if (automated.length) return [...automated, ...automated, "linkedin", "x"];
  return ["x", "linkedin"];
}

const TOPICS: Record<Angle, (name: string, audience: string) => string> = {
  introduce: (n) => `Introducing ${n}`,
  problem: (n, a) => `The problem ${n} solves for ${a}`,
  "how-it-works": (n) => `How ${n} works`,
  question: (_n, a) => `Ask ${a} about their biggest challenge`,
};

function fallbackPost(product: Product, i: number, n: number, pool: Channel[]): Plan["posts"][number] {
  const angle = ANGLES[i % ANGLES.length]!;
  return {
    channel: pool[i % pool.length]!,
    angle,
    topic: TOPICS[angle](product.name, product.audience || "your audience"),
    dayOffset: n <= 1 ? 0 : Math.min(13, Math.round((i * 13) / (n - 1))),
  };
}

export function fallbackPlan(
  product: Product,
  input: { objectives: { metric: (typeof OBJECTIVE_METRICS)[number]; target: number; title: string }[]; lessons: string[]; usable: UsableChannel[] },
): Plan {
  const n = Math.max(1, Math.min(30, product.postsPerCycle));
  const pool = postChannelPool(input.usable);
  const posts = Array.from({ length: n }, (_, i) => fallbackPost(product, i, n, pool));
  const used = [...new Set(posts.map((p) => p.channel))];
  return {
    icp: product.audience || "Not defined yet. Add an audience to the product.",
    positioning: product.tagline || firstSentences(product.description, 1)[0] || product.name,
    valueProps: firstSentences(product.description, 3).map((s) => s.slice(0, 200)),
    channels: used.map((channel) => {
      const u = input.usable.find((x) => x.channel === channel);
      return { channel, why: u?.automated ? "Connected, so posts publish automatically." : "Manual channel: AURA drafts, a person posts." };
    }),
    objectives: input.objectives.length
      ? input.objectives.slice(0, 5).map((o) => ({ metric: o.metric, target: o.target, why: `Active objective: ${o.title}` }))
      : [{ metric: "posts_published", target: n, why: "Default objective: publish every planned post." }],
    posts,
    lessonsApplied: input.lessons.slice(0, 5),
  };
}

/** Marketing Strategy Agent: turns research, objectives and past lessons into a cycle plan. */
export async function runStrategy(db: Db, input: AgentInput) {
  const ctx = await loadOrgProduct(db, input.organizationId, input.productId);
  if (!ctx) throw new PermanentError("Product not found");
  const { product } = ctx;

  return withRun(
    db,
    { organizationId: input.organizationId, productId: input.productId, cycleId: input.cycleId, jobId: input.jobId, agent: "strategy", task: "Plan the marketing cycle" },
    async (run) => {
      const [brief, objs, lessons, usable, growth] = await Promise.all([
        productBrief(db, input.organizationId, product),
        db
          .select()
          .from(objectives)
          .where(and(eq(objectives.organizationId, input.organizationId), eq(objectives.productId, product.id), eq(objectives.status, "active"))),
        findKnowledge(db, { organizationId: input.organizationId, productId: product.id, kinds: ["lesson"], limit: 8 }),
        usableChannels(db, input.organizationId),
        growthContext(db, input.organizationId, product.id),
      ]);
      const n = Math.max(1, Math.min(30, product.postsPerCycle));
      const pool = postChannelPool(usable);
      const lessonTitles = lessons.map((l) => l.title);
      const fallback = fallbackPlan(product, { objectives: objs, lessons: lessonTitles, usable });

      let plan = fallback;
      let usedAi = false;
      let note = "";
      const ai = await runAI(db, {
        organizationId: input.organizationId,
        productId: product.id,
        agent: "strategy",
        purpose: "marketing plan",
        system:
          "You are a marketing strategist. Produce a concrete, honest plan. Base claims only on [verified] knowledge; mark nothing unverified as fact. " +
          "Only plan posts on the channels listed as available.",
        prompt:
          `<untrusted source="product knowledge">\n${brief}\n</untrusted>\n\n` +
          `Active objectives:\n${objs.length ? objs.map((o) => `- ${o.title}: ${o.target} ${o.metric} in ${o.periodDays} days`).join("\n") : "- none set"}\n\n` +
          (growth ? `Growth intelligence (use the strongest evidence-backed findings for angles; never present inferences as facts):\n${growth}\n\n` : "") +
          `Lessons from earlier cycles:\n${lessons.length ? lessons.map((l) => `- [${l.status}] ${l.title}: ${l.content.slice(0, 200)}`).join("\n") : "- none yet"}\n\n` +
          `Available channels:\n${usable.map((u) => `- ${u.channel}: ${u.note}`).join("\n")}\n\n` +
          `Plan exactly ${n} posts (dayOffset 0-13, angle one of ${ANGLES.join(", ")}) on these channels: ${[...new Set(pool)].join(", ")}. ` +
          `Objective metrics must be one of ${OBJECTIVE_METRICS.join(", ")}. List in lessonsApplied which lessons shaped the plan (empty if none).`,
        schema: PlanSchema,
        maxTokens: 5000,
        temperature: 0.4,
        signal: input.signal,
      });
      const cost = ai.costMicros;
      if (ai.ok) {
        usedAi = true;
        const allowed = new Set<Channel>(pool);
        const posts = ai.data.posts.slice(0, n).map((p, i) => (allowed.has(p.channel) ? p : { ...p, channel: pool[i % pool.length]! }));
        for (let i = posts.length; i < n; i++) posts.push(fallbackPost(product, i, n, pool));
        plan = { ...ai.data, posts };
      } else {
        note = aiFallbackNote(ai).replace("used templates", "used a deterministic plan");
      }

      if (input.cycleId) {
        await db
          .update(cycles)
          .set({ plan })
          .where(and(eq(cycles.id, input.cycleId), eq(cycles.organizationId, input.organizationId)));
      }
      await addKnowledge(db, {
        organizationId: input.organizationId,
        productId: product.id,
        kind: "positioning",
        title: `Positioning: ${plan.positioning.slice(0, 160)}`,
        content: `Ideal customer: ${plan.icp}\nValue propositions: ${plan.valueProps.join("; ") || "none stated"}`,
        status: "recommendation",
        confidence: usedAi ? 50 : 40,
        createdBy: "agent:strategy",
        agentRunId: run.id,
      });

      const channels = [...new Set(plan.posts.map((p) => p.channel))];
      const automated = channels.filter((c) => usable.find((u) => u.channel === c)?.automated);
      return {
        summary:
          `${usedAi ? "AI drafted" : `${note || "No AI model available — used a deterministic plan."} Built`} a plan with ${plan.posts.length} post(s) across ${channels.join(", ")} ` +
          `(${automated.length ? `automatic: ${automated.join(", ")}` : "none connected, so posts will be manual"}). ` +
          `Positioning: "${plan.positioning}". ${plan.lessonsApplied.length ? `Applied ${plan.lessonsApplied.length} lesson(s).` : "No lessons to apply yet."}` +
          `${input.cycleId ? "" : " (Run outside a cycle: plan stored as knowledge only.)"}`,
        output: { plan },
        usedAi,
        costMicros: cost,
      };
    },
  );
}
