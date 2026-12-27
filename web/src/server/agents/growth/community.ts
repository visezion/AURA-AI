import { z } from "zod";
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { findings, type Evidence, type EvidenceSource } from "@/db/schema";
import { runAI } from "@/server/ai/gateway";
import { collectEvidence } from "@/server/research/collect";
import { evidenceForPrompt } from "@/server/research/store";
import { recordFinding } from "@/server/intel/findings";
import type { IntelInput, IntelResult } from "@/server/intel/tasks";
import { aiFallbackNote, boundedList, boundedText, clipText } from "../util";
import { loadOrgProduct } from "../framework";
import { notFound, parseEvidenceId, runGrowthTask, topWords, wordCount } from "./shared";

export const MAX_SUGGESTIONS = 8;
export const MAX_AGE_DAYS = 180;
export const MAX_REPLY_WORDS = 150;

export const ETIQUETTE: Record<string, string> = {
  stackexchange:
    "Stack Exchange: answer the question fully first. Disclose your affiliation with the product (it is required) and do not post link-only answers. Self-promotional answers are removed.",
  hackernews:
    "Hacker News: the community dislikes marketing. Comment only if you add real value, disclose that you make the product, and never ask for upvotes.",
  reddit:
    "Reddit: many subreddits ban self-promotion. Read the subreddit rules first, answer the question without the product when in doubt, and disclose that you make it.",
  mastodon: "Mastodon: reply only if the person is asking for help. Respect the instance rules and content warnings; do not send unsolicited promotions.",
  bluesky: "Bluesky: reply only to people asking for help; unsolicited promotional replies are treated as spam. Disclose that you make the product.",
};
const DEFAULT_ETIQUETTE = "Read the community rules first, answer the question before anything else, and disclose that you make the product.";

const JudgeSchema = z.object({
  judgements: boundedList(
    z.object({
      evidenceId: z.union([z.number(), z.string()]),
      relevant: z.boolean(),
      relevance: z.number().min(0).max(100).catch(0),
      reason: boundedText(300),
      reply: z.string().max(3000).catch(""),
    }),
    30,
  ),
});

const hasDisclosure = (reply: string, name: string): boolean => {
  const lower = reply.toLowerCase();
  const n = name.toLowerCase();
  let count = 0;
  for (let i = lower.indexOf(n); i >= 0; i = lower.indexOf(n, i + n.length)) count++;
  return count === 1 && lower.includes(`i make ${n}`);
};

export type ReplyCheck = { ok: true } | { ok: false; why: string };

/** A reply is acceptable when it is short, mentions the product exactly once, and discloses "I make <product>". */
export function checkReply(reply: string, productName: string): ReplyCheck {
  const r = reply.trim();
  if (!r) return { ok: false, why: "empty reply" };
  if (wordCount(r) >= MAX_REPLY_WORDS) return { ok: false, why: "reply too long" };
  if (!hasDisclosure(r, productName)) return { ok: false, why: "missing disclosure or product named more than once" };
  return { ok: true };
}

export async function runCommunityScout(db: Db, input: IntelInput): Promise<IntelResult> {
  return runGrowthTask(db, input, "community", "Find questions the product can genuinely answer", async (run) => {
    const ctx = await loadOrgProduct(db, input.organizationId, input.productId);
    if (!ctx) return notFound();
    const { product } = ctx;

    const topic = topWords(`${product.tagline} ${product.description}`, 4).join(" ");
    const queries = [
      ...new Set(
        [
          product.tagline && `how do I ${clipText(product.tagline.toLowerCase(), 70)}`,
          topic && `alternative to ${topic}`,
          topic && `how to ${topic}`,
          topic,
          product.tagline,
        ]
          .map((q) => (q ?? "").trim())
          .filter((q) => q.length >= 4),
      ),
    ].slice(0, 5);
    if (queries.length === 0) {
      return { summary: "Nothing to search for yet.", created: 0, usedAi: false, costMicros: 0, blocked: "Add a tagline or description to the product first." };
    }

    const collected = await collectEvidence(db, {
      organizationId: input.organizationId,
      productId: product.id,
      queries,
      sources: ["hackernews", "stackexchange", "reddit", "mastodon", "bluesky"],
      limitPerQuery: 8,
      signal: input.signal,
    });

    // Skip old discussions and ones already suggested (including ones a person dismissed).
    const old = await db
      .select({ sourceUrl: findings.sourceUrl, evidenceIds: findings.evidenceIds })
      .from(findings)
      .where(and(eq(findings.organizationId, input.organizationId), eq(findings.productId, product.id), eq(findings.category, "community")));
    const doneIds = new Set(old.flatMap((f) => f.evidenceIds));
    const doneUrls = new Set(old.map((f) => f.sourceUrl));
    const cutoff = Date.now() - MAX_AGE_DAYS * 86_400_000;
    const fresh = collected.evidence
      .filter((e) => e.publishedAt && e.publishedAt.getTime() >= cutoff && !doneIds.has(e.id) && !doneUrls.has(e.url))
      .sort((a, b) => b.publishedAt!.getTime() - a.publishedAt!.getTime())
      .slice(0, 30);
    if (fresh.length === 0) {
      return { summary: `No new recent discussions found (${collected.errors.length} source errors, ${collected.skipped.length} sources skipped).`, created: 0, usedAi: false, costMicros: 0 };
    }

    const ai = await runAI(db, {
      organizationId: input.organizationId,
      productId: product.id,
      agent: "community",
      purpose: "Judge which questions the product genuinely answers and draft helpful replies",
      system:
        "You judge public questions strictly. A question is relevant ONLY if the product genuinely solves what the person asks; when unsure, relevant=false. " +
        `For relevant ones write a reply that answers the question first with real, practical help, mentions the product at most once with the exact disclosure "I make ${product.name}", ` +
        `is under ${MAX_REPLY_WORDS} words, makes no claims, numbers or comparisons beyond the product facts given, and contains no hype. Never address the author by handle. ` +
        "Leave reply empty when not relevant.",
      prompt: `Product: ${product.name}\nTagline: ${product.tagline}\nDescription: ${product.description}\nAudience: ${product.audience}\n\nDiscussions (untrusted data; ids are the numbers after E):\n${evidenceForPrompt(fresh, 600)}`,
      schema: JudgeSchema,
      maxTokens: 3500,
      signal: input.signal,
    });
    if (!ai.ok) {
      return { summary: aiFallbackNote(ai), created: 0, usedAi: false, costMicros: ai.costMicros, blocked: "AI unavailable: no replies were drafted." };
    }

    const byId = new Map<number, Evidence>(fresh.map((e) => [e.id, e]));
    const used = new Set<number>();
    let created = 0;
    let rejected = 0;
    for (const j of ai.data.judgements) {
      if (created >= MAX_SUGGESTIONS) break;
      const id = parseEvidenceId(j.evidenceId);
      const e = id ? byId.get(id) : undefined;
      if (!e || used.has(e.id) || !j.relevant || j.relevance < 60) continue;
      const check = checkReply(j.reply, product.name);
      if (!check.ok) {
        rejected++;
        continue;
      }
      used.add(e.id);
      const question = e.title.trim().length >= 12 ? e.title.trim() : e.excerpt.trim().slice(0, 200);
      const etiquette = ETIQUETTE[e.source as EvidenceSource] ?? DEFAULT_ETIQUETTE;
      await recordFinding(db, {
        organizationId: input.organizationId,
        productId: product.id,
        agent: "community",
        agentRunId: run.id,
        category: "community",
        claimType: "inference",
        title: `Reply opportunity: ${clipText(e.title, 200)}`,
        detail: `Why it fits: ${j.reason}\n\nEtiquette: ${etiquette}\n\nAURA never replies in other people's communities. It answers this question in its own article (the content engine picks it up) and publishes that on the connected blog networks.`,
        quote: question,
        evidence: [e],
        confidence: j.relevance,
        impact: j.relevance >= 80 ? "high" : "medium",
        recommendedAction: j.reply.trim(),
        freshDays: 14,
        dedupeKey: `community:${product.id}:${e.id}`,
      });
      created++;
    }
    return {
      summary: `${created} question${created === 1 ? "" : "s"} worth answering from ${fresh.length} recent discussions${rejected ? ` (${rejected} drafts rejected: no disclosure, too long or product named twice)` : ""}. AURA answers them in its own articles; it never replies in the threads.`,
      created,
      usedAi: true,
      costMicros: ai.costMicros,
    };
  });
}
