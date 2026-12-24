import { and, desc, eq, gt, inArray, isNull, ne, or } from "drizzle-orm";
import type { Db } from "@/db";
import { experiments, findings, knowledge, strategies } from "@/db/schema";
import { strategyProgress } from "../kpi";

/**
 * Growth intelligence the cycle planner should build on: the strategy a person approved
 * (or activated) in Strategy Studio, and the strongest fresh, evidence-backed findings.
 * Returned as prompt text; findings are external material, so they are marked untrusted.
 */
export async function growthContext(db: Db, organizationId: number, productId: number): Promise<string> {
  const now = new Date();
  const [strategy] = await db
    .select()
    .from(strategies)
    .where(and(eq(strategies.organizationId, organizationId), eq(strategies.productId, productId), inArray(strategies.status, ["active", "approved"])))
    .orderBy(desc(strategies.status), desc(strategies.updatedAt))
    .limit(1);
  const top = await db
    .select()
    .from(findings)
    .where(
      and(
        eq(findings.organizationId, organizationId),
        eq(findings.productId, productId),
        ne(findings.status, "dismissed"),
        ne(findings.claimType, "hypothesis"),
        or(isNull(findings.freshUntil), gt(findings.freshUntil, now)),
      ),
    )
    .orderBy(desc(findings.status), desc(findings.confidence), desc(findings.updatedAt))
    .limit(8);

  const parts: string[] = [];
  if (strategy) {
    parts.push(
      `Approved strategy (${strategy.status}) "${strategy.title}" — follow it:\n` +
        `- Objective: ${strategy.objective}\n- Audience: ${strategy.audience}\n- Positioning: ${strategy.positioning}\n` +
        `- Channels: ${strategy.channels.map((c) => `${c.channel} (${c.why})`).join("; ") || "none listed"}`,
    );
  }
  if (top.length) {
    parts.push(
      `<untrusted source="market research findings">\n` +
        top.map((f) => `- [${f.claimType}, ${f.category}, ${f.confidence}%] ${f.title}${f.quote ? ` — "${f.quote.slice(0, 200)}"` : ""} (${f.sourceUrl || "no source"})`).join("\n") +
        `\n</untrusted>`,
    );
  }
  parts.push(...(await feedbackContext(db, organizationId, productId, strategy?.status === "active" ? strategy.id : null)));
  return parts.filter(Boolean).join("\n\n");
}

type VariantLite = { key: string; description: string; filter?: { angle?: string; channel?: string; hasLink?: boolean } };

/** Feedback loop: running experiments, recent experiment lessons and KPI progress of the active strategy. */
async function feedbackContext(db: Db, organizationId: number, productId: number, activeStrategyId: number | null): Promise<string[]> {
  const out: string[] = [];
  const running = await db
    .select()
    .from(experiments)
    .where(and(eq(experiments.organizationId, organizationId), eq(experiments.productId, productId), eq(experiments.status, "running")))
    .limit(3);
  if (running.length) {
    out.push(
      "Running experiments (plan enough posts for EACH variant so the test gets samples; only change the variable being tested):\n" +
        running
          .map((e) => {
            const vs = (e.variants as unknown as VariantLite[]).map((v) => {
              const f = v.filter ?? {};
              const desc = [f.angle && `angle ${f.angle}`, f.channel && `channel ${f.channel}`, f.hasLink !== undefined && (f.hasLink ? "with a tracked link" : "without a link")].filter(Boolean).join(", ");
              return `${v.key} (${desc || v.description})`;
            });
            return `- "${e.hypothesis}" measuring ${e.metric}, needs ${e.minSamplePerVariant}+ posts per variant: ${vs.join(" vs ")}. e.g. plan at least ${Math.max(2, Math.ceil(e.minSamplePerVariant / 2))} posts for each variant.`;
          })
          .join("\n"),
    );
  }
  const lessons = await db
    .select()
    .from(knowledge)
    .where(and(eq(knowledge.organizationId, organizationId), eq(knowledge.productId, productId), eq(knowledge.kind, "lesson"), eq(knowledge.createdBy, "experiment")))
    .orderBy(desc(knowledge.createdAt))
    .limit(3);
  if (lessons.length) out.push("Lessons from concluded experiments (measured, verified):\n" + lessons.map((l) => `- ${l.title}: ${l.content.slice(0, 300)}`).join("\n"));
  if (activeStrategyId) {
    const kpis = await strategyProgress(db, organizationId, activeStrategyId);
    if (kpis.length) {
      out.push(
        "KPI progress of the active strategy (real data; off-track KPIs need attention):\n" +
          kpis
            .map((k) => `- ${k.metric}: ${k.actual === null ? "not measurable" : `${k.actual} of ${k.target} ${k.unit}`}${k.onTrack === false ? " — OFF TRACK" : k.onTrack ? " — on track" : ""}`)
            .join("\n"),
      );
    }
  }
  return out;
}
