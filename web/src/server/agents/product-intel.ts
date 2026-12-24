import { and, asc, desc, eq, gt, inArray, isNull, ne, or } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db";
import { findings, productSuggestions, type Finding, type ProductSuggestion } from "@/db/schema";
import { sha256 } from "../crypto";
import { runAI } from "../ai/gateway";
import { untrustedBlock } from "../ai/untrusted";
import { linkEntities } from "../intel/findings";
import type { IntelInput, IntelResult } from "../intel/tasks";
import { buildComparison } from "./intel/compare";
import { loadOrgProduct, productBrief, withRun } from "./framework";
import { aiFallbackNote, boundedList, boundedText, throwIfAborted } from "./util";

export const SUGGESTION_KINDS = ["feature", "improvement", "bug", "docs", "onboarding", "pricing", "positioning"] as const;
const CATEGORIES = ["feature_request", "pain", "question", "product_gap", "alternative_request", "competitor_change"] as const;
const MAX_FINDINGS = 60;

const suggestionsSchema = z.object({
  suggestions: boundedList(
    z.object({
      kind: z.enum(SUGGESTION_KINDS),
      title: boundedText(140),
      problem: boundedText(900),
      proposal: boundedText(900),
      findingIds: z.array(z.number().int()).max(30),
      impact: z.enum(["low", "medium", "high"]),
      confidence: z.number().min(0).max(100),
    }),
    8,
  ),
});

const normTitle = (t: string) => t.toLowerCase().replace(/\W+/g, " ").trim();

/** Accepted suggestions of one organisation (optionally one product), oldest first. Used by the export. */
export async function acceptedSuggestions(db: Db, organizationId: number, productId?: number): Promise<ProductSuggestion[]> {
  return db
    .select()
    .from(productSuggestions)
    .where(
      and(
        eq(productSuggestions.organizationId, organizationId),
        eq(productSuggestions.status, "accepted"),
        productId ? eq(productSuggestions.productId, productId) : undefined,
      ),
    )
    .orderBy(asc(productSuggestions.kind), asc(productSuggestions.id));
}

/**
 * Groups market findings into product suggestions. Suggestions are advisory text only: they never
 * change the product, its code or its pricing. Each one cites findings; evidence count and the
 * confidence ceiling are computed here, not taken from the model.
 */
export async function runProductIntel(db: Db, input: IntelInput): Promise<IntelResult> {
  const ctx = await loadOrgProduct(db, input.organizationId, input.productId);
  if (!ctx) return { summary: "Product not found.", created: 0, usedAi: false, costMicros: 0, blocked: "Product not found." };
  const { product } = ctx;
  const out = await withRun<IntelResult>(
    db,
    { organizationId: input.organizationId, productId: input.productId, cycleId: input.cycleId, jobId: input.jobId, agent: "product_intel", task: "Product suggestions from evidence" },
    async (run) => {
      const blocked = (why: string, costMicros = 0) => ({
        summary: why,
        status: "blocked" as const,
        usedAi: false,
        costMicros,
        value: { summary: why, created: 0, usedAi: false, costMicros, blocked: why },
      });
      const rows: Finding[] = await db
        .select()
        .from(findings)
        .where(
          and(
            eq(findings.organizationId, input.organizationId),
            eq(findings.productId, input.productId),
            inArray(findings.category, [...CATEGORIES]),
            ne(findings.status, "dismissed"),
            ne(findings.status, "stale"),
            or(isNull(findings.freshUntil), gt(findings.freshUntil, new Date())),
          ),
        )
        .orderBy(desc(findings.confidence), desc(findings.id))
        .limit(MAX_FINDINGS);
      if (!rows.length) return blocked("Run market research first: there are no current findings to base suggestions on.");
      throwIfAborted(input.signal);

      const comparison = await buildComparison(db, input.organizationId, input.productId, { recordGaps: false });
      const brief = await productBrief(db, input.organizationId, product);
      const lines = rows.map(
        (f) => `#${f.id} [${f.category}/${f.claimType}] ${f.title}${f.detail ? ` — ${f.detail.slice(0, 300)}` : ""}${f.quote ? ` | quote: "${f.quote.slice(0, 300)}"` : ""}`,
      );
      const prompt = [
        brief,
        "",
        "Findings (cite them by id):",
        untrustedBlock("findings", lines.join("\n")),
        comparison.gaps.length ? `\nFeatures several competitors state that this product's description does not mention (may exist but be undocumented):\n${comparison.gaps.map((g) => `- ${g}`).join("\n")}` : "",
        "",
        "Group these into 0 to 8 product suggestions for the product team. For each: kind (feature, improvement, bug, docs, onboarding, pricing, positioning), a short title, the problem (what users struggle with, in their words where quoted), a concrete proposal, the ids of the supporting findings, impact and confidence (0-100).",
        "Only suggest what the findings support; return fewer suggestions rather than inventing. Pricing suggestions are advice only and never a price change. Never claim a feature is missing; say it may be missing or undocumented.",
      ].join("\n");

      const ai = await runAI(db, {
        organizationId: input.organizationId,
        productId: input.productId,
        agent: "product_intel",
        purpose: "product_suggestions",
        system: "You are a product analyst. You turn evidence of user needs into suggestions for a product team. You never state anything the findings do not support.",
        prompt,
        schema: suggestionsSchema,
        maxTokens: 3000,
        temperature: 0.3,
        signal: input.signal,
      });
      if (!ai.ok) return blocked(`${aiFallbackNote(ai).replace(" — used templates.", "")}. No suggestions were created.`, ai.costMicros);

      const byId = new Map(rows.map((f) => [f.id, f]));
      let created = 0;
      let dropped = 0;
      for (const s of ai.data.suggestions) {
        const support = [...new Set(s.findingIds)].map((id) => byId.get(id)).filter((f): f is Finding => !!f);
        if (!support.length) {
          dropped++;
          continue;
        }
        const evidenceIds = new Set(support.flatMap((f) => f.evidenceIds));
        const onlyHypotheses = support.every((f) => f.claimType === "hypothesis");
        const noFacts = support.every((f) => f.claimType !== "fact");
        const cap = onlyHypotheses ? 40 : noFacts ? 80 : 100;
        const confidence = Math.max(0, Math.min(cap, Math.round(s.confidence)));
        const title = s.title.trim().slice(0, 300);
        const dedupeKey = sha256(`${input.productId}:${s.kind}:${normTitle(title)}`);
        const values = {
          kind: s.kind,
          title,
          problem: s.problem,
          proposal: s.proposal,
          findingIds: support.map((f) => f.id),
          evidenceCount: evidenceIds.size,
          impact: s.impact,
          confidence,
          agentRunId: run.id,
          updatedAt: new Date(),
        };
        const [existing] = await db
          .select({ id: productSuggestions.id })
          .from(productSuggestions)
          .where(and(eq(productSuggestions.organizationId, input.organizationId), eq(productSuggestions.dedupeKey, dedupeKey)));
        let id: number;
        if (existing) {
          // A person's decision (status) is kept.
          await db.update(productSuggestions).set(values).where(eq(productSuggestions.id, existing.id));
          id = existing.id;
        } else {
          const [row] = await db
            .insert(productSuggestions)
            .values({ ...values, organizationId: input.organizationId, productId: input.productId, dedupeKey })
            .returning({ id: productSuggestions.id });
          id = row!.id;
        }
        created++;
        for (const f of support) await linkEntities(db, input.organizationId, { type: "product_suggestion", id }, "based_on", { type: "finding", id: f.id });
      }
      const summary = `Wrote ${created} product suggestion(s) from ${rows.length} finding(s)${dropped ? `; dropped ${dropped} without supporting findings` : ""}.`;
      return {
        summary,
        usedAi: true,
        costMicros: ai.costMicros,
        output: { created, dropped },
        value: { summary, created, usedAi: true, costMicros: ai.costMicros },
      };
    },
  );
  return out ?? { summary: "No result.", created: 0, usedAi: false, costMicros: 0 };
}
