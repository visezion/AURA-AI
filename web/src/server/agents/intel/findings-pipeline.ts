import { z } from "zod";
import type { Db } from "@/db";
import { CLAIM_TYPES, type AgentKind, type FindingCategory, type Product } from "@/db/schema";
import { runAI } from "@/server/ai/gateway";
import type { IntelInput, IntelResult } from "@/server/intel/tasks";
import { recordFinding } from "@/server/intel/findings";
import { PermanentError } from "../../jobs/worker";
import { loadOrgProduct, withRun } from "../framework";
import { aiFallbackNote, boundedText, throwIfAborted } from "../util";
import { CATEGORY_HELP, gatherEvidence, planQueries, promptEvidence, refList, resolveCited } from "./shared";

export type PipelineSpec = {
  agent: Extract<AgentKind, "market" | "customer">;
  task: string;
  label: string;
  categories: readonly FindingCategory[];
  focus: string;
  queries: (p: Product) => string[];
};

const FindingsSchema = z.object({
  findings: z
    .array(
      z.object({
        category: z.string(),
        title: boundedText(200),
        detail: boundedText(800).optional(),
        claimType: z.enum(CLAIM_TYPES).catch("hypothesis"),
        quote: z.string().max(800).optional(),
        evidenceIds: refList,
        confidence: z.number().catch(40),
        impact: z.enum(["low", "medium", "high"]).catch("medium"),
        recommendedAction: boundedText(400).optional(),
      }),
    )
    .max(14)
    .default([]),
});

/** Shared pipeline: queries -> public evidence -> one AI call -> findings that each cite stored evidence. */
export async function runFindingsPipeline(db: Db, input: IntelInput, spec: PipelineSpec): Promise<IntelResult> {
  const ctx = await loadOrgProduct(db, input.organizationId, input.productId);
  if (!ctx) throw new PermanentError("Product not found");
  const { product } = ctx;

  const result = await withRun<IntelResult>(
    db,
    { organizationId: input.organizationId, productId: input.productId, cycleId: input.cycleId, jobId: input.jobId, agent: spec.agent, task: spec.task },
    async (run) => {
      const plan = await planQueries(db, { organizationId: input.organizationId, productId: input.productId, agent: spec.agent, purpose: spec.focus, product, fallback: spec.queries(product), signal: input.signal });
      const queries = plan.queries;
      const { items, notes } = await gatherEvidence(db, { organizationId: input.organizationId, productId: input.productId, queries, signal: input.signal });
      throwIfAborted(input.signal);
      const noteText = notes.length ? ` Notes: ${notes.slice(0, 4).join("; ")}.` : "";

      const finish = (r: IntelResult, status: "succeeded" | "blocked" = "succeeded") => ({
        summary: r.blocked ?? r.summary,
        output: { queries, evidence: items.length, notes },
        usedAi: r.usedAi || plan.usedAi,
        costMicros: r.costMicros + plan.costMicros,
        status,
        value: { ...r, usedAi: r.usedAi || plan.usedAi, costMicros: r.costMicros + plan.costMicros },
      });

      if (items.length === 0) {
        const blocked = `No public evidence was found for ${queries.length} searches, so nothing was recorded.${noteText}`;
        return finish({ summary: blocked, created: 0, usedAi: false, costMicros: 0, blocked }, "blocked");
      }

      const ai = await runAI(db, {
        organizationId: input.organizationId,
        productId: input.productId,
        agent: spec.agent,
        purpose: spec.task,
        system:
          `You are a research analyst. ${spec.focus} ` +
          "Use ONLY the numbered evidence. Every finding must cite evidence ids (like E12) and, where possible, a quote copied exactly from that evidence. " +
          "claimType: 'fact' = the evidence literally says it (quote required); 'inference' = you conclude it from the evidence; 'hypothesis' = an untested idea. " +
          "Never invent numbers, people, companies or quotes. If the evidence supports nothing, return an empty list.",
        prompt:
          `Product: ${product.name}\nTagline: ${product.tagline}\nDescription: ${product.description}\nAudience: ${product.audience}\n\n` +
          `Allowed categories:\n${spec.categories.map((c) => `- ${c}: ${CATEGORY_HELP[c] ?? c}`).join("\n")}\n\n` +
          `Evidence:\n${promptEvidence(items)}\n\n` +
          `Reply with JSON: { "findings": [{ "category", "title", "detail", "claimType", "quote", "evidenceIds": ["E12"], "confidence": 0-100, "impact": "low|medium|high", "recommendedAction" }] }`,
        schema: FindingsSchema,
        maxTokens: 4000,
        temperature: 0.2,
        signal: input.signal,
      });

      if (!ai.ok) {
        const blocked = `${aiFallbackNote(ai).replace(" — used templates.", ".")} ${items.length} evidence items were stored; no findings were recorded.`;
        return finish({ summary: blocked, created: 0, usedAi: false, costMicros: ai.costMicros, blocked }, "blocked");
      }

      let recorded = 0;
      let downgraded = 0;
      let dropped = 0;
      for (const f of ai.data.findings) {
        const category = f.category as FindingCategory;
        if (!spec.categories.includes(category)) {
          dropped++;
          continue;
        }
        const cited = await resolveCited(db, input.organizationId, f.evidenceIds);
        if (cited.length === 0) {
          dropped++; // nothing real to cite: never record
          continue;
        }
        const r = await recordFinding(db, {
          organizationId: input.organizationId,
          productId: input.productId,
          agent: spec.agent,
          agentRunId: run.id,
          category,
          claimType: f.claimType,
          title: f.title,
          detail: f.detail,
          quote: f.quote,
          evidence: cited,
          confidence: f.confidence,
          impact: f.impact,
          recommendedAction: f.recommendedAction,
        });
        recorded++;
        if (r.downgraded) downgraded++;
      }
      const summary =
        `${spec.label}: ${recorded} finding(s) from ${items.length} evidence items` +
        (downgraded ? `, ${downgraded} downgraded because the quote was not found` : "") +
        (dropped ? `, ${dropped} dropped (no valid evidence)` : "") +
        `.${noteText}`;
      return finish({ summary, created: recorded, usedAi: true, costMicros: ai.costMicros });
    },
  );
  return result ?? { summary: "No result", created: 0, usedAi: false, costMicros: 0 };
}
