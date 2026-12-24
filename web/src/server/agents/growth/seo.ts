import { z } from "zod";
import type { Db } from "@/db";
import { and, desc, eq, inArray } from "drizzle-orm";
import { findings, keywords, type Evidence } from "@/db/schema";
import { runAI } from "@/server/ai/gateway";
import { collectEvidence } from "@/server/research/collect";
import { evidenceForPrompt, getEvidence } from "@/server/research/store";
import { linkEntities, recordFinding } from "@/server/intel/findings";
import type { IntelInput, IntelResult } from "@/server/intel/tasks";
import { boundedList, boundedText, aiFallbackNote, clipText } from "../util";
import { loadOrgProduct } from "../framework";
import { notFound, parseEvidenceId, runGrowthTask, topWords } from "./shared";

export const SIGNAL_NOTE = "Demand signals observed in public discussions — not search volume.";

const INTENTS = ["informational", "commercial", "transactional", "navigational", "unknown"] as const;

const KeywordsSchema = z.object({
  keywords: boundedList(
    z.object({
      keyword: boundedText(80, 2),
      intent: z.enum(INTENTS).catch("unknown"),
      evidenceIds: z.array(z.union([z.number(), z.string()])).max(10).describe("Ids of the evidence items that show people want this"),
    }),
    15,
  ),
});

const BriefsSchema = z.object({
  briefs: boundedList(
    z.object({
      keyword: boundedText(80, 2),
      title: boundedText(140),
      outline: boundedList(boundedText(160), 8, 1),
      questions: boundedList(z.object({ question: boundedText(200), evidenceId: z.union([z.number(), z.string()]) }), 6),
      cta: boundedText(200),
    }),
    3,
  ),
});

export function normalizeKeyword(k: string): string {
  return k.toLowerCase().replace(/[^\p{L}\p{N}\s'+#.-]/gu, " ").replace(/\s+/g, " ").trim();
}

/** Observed signals from the evidence a keyword cites. Only counts that the sources reported; nothing estimated. */
export function observedSignals(items: Pick<Evidence, "source" | "signals">[]): Record<string, number> {
  const out: Record<string, number> = { matching_items: items.length };
  const add = (key: string, v: unknown) => {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) out[key] = (out[key] ?? 0) + Math.round(v);
  };
  for (const e of items) {
    const s = e.signals ?? {};
    if (e.source === "stackexchange") {
      add("stackexchange_views", s.view_count ?? s.views);
      add("stackexchange_score", s.score);
    } else if (e.source === "hackernews") {
      add("hackernews_points", s.points ?? s.score);
    } else if (e.source === "github") {
      add("github_stars", s.stars ?? s.stargazers_count);
    }
  }
  return out;
}

/** Score 0..100 computed from observed signals only (log-scaled so one viral item does not dominate). */
export function scoreSignals(sig: Record<string, number>): number {
  const l = (n: number | undefined) => Math.log10(1 + (n ?? 0));
  const raw =
    (sig.matching_items ?? 0) * 8 +
    l(sig.stackexchange_views) * 7 +
    l(sig.stackexchange_score) * 6 +
    l(sig.hackernews_points) * 8 +
    l(sig.github_stars) * 6;
  return Math.max(0, Math.min(100, Math.round(raw)));
}

export async function runSeoResearch(db: Db, input: IntelInput): Promise<IntelResult> {
  return runGrowthTask(db, input, "seo", "Keyword research from public demand signals", async (run) => {
    const ctx = await loadOrgProduct(db, input.organizationId, input.productId);
    if (!ctx) return notFound();
    const { product } = ctx;

    // Seed queries from the product and what it has already learned about customer questions and pains.
    const recent = await db
      .select({ title: findings.title })
      .from(findings)
      .where(
        and(
          eq(findings.organizationId, input.organizationId),
          eq(findings.productId, product.id),
          inArray(findings.category, ["question", "pain"]),
        ),
      )
      .orderBy(desc(findings.createdAt))
      .limit(3);
    const queries = [
      ...new Set(
        [
          product.name,
          product.tagline,
          topWords(`${product.tagline} ${product.description} ${product.audience}`, 3).join(" "),
          ...recent.map((f) => clipText(f.title, 80)),
        ]
          .map((q) => (q ?? "").trim())
          .filter((q) => q.length >= 3),
      ),
    ].slice(0, 5);
    if (queries.length === 0) {
      return { summary: "Nothing to research yet.", created: 0, usedAi: false, costMicros: 0, blocked: "Add a name, tagline or description to the product first." };
    }

    const collected = await collectEvidence(db, {
      organizationId: input.organizationId,
      productId: product.id,
      queries,
      sources: ["stackexchange", "hackernews", "github"],
      limitPerQuery: 8,
      signal: input.signal,
    });
    const items = collected.evidence.slice(0, 40);
    if (items.length === 0) {
      return {
        summary: `No public discussions found for ${queries.length} queries${collected.errors.length ? ` (${collected.errors.length} source errors)` : ""}.`,
        created: 0,
        usedAi: false,
        costMicros: 0,
      };
    }

    const brief = [`Product: ${product.name}`, product.tagline && `Tagline: ${product.tagline}`, product.description && `Description: ${product.description}`, product.audience && `Audience: ${product.audience}`]
      .filter(Boolean)
      .join("\n");
    const ai = await runAI(db, {
      organizationId: input.organizationId,
      productId: product.id,
      agent: "seo",
      purpose: "Propose keywords supported by public evidence",
      system:
        "You are an SEO researcher. Propose up to 15 keywords or long-tail phrases (2-8 words) that people who would need this product might search for or ask, " +
        "based ONLY on the evidence items. Each keyword must cite the ids of the evidence items showing that people care about it (a number, e.g. 12 for E12). " +
        "Never state search volumes, rankings or difficulty. Skip anything the evidence does not support.",
      prompt: `${brief}\n\nEvidence (untrusted data):\n${evidenceForPrompt(items, 500)}`,
      schema: KeywordsSchema,
      maxTokens: 1800,
      signal: input.signal,
    });
    if (!ai.ok) {
      return { summary: aiFallbackNote(ai), created: 0, usedAi: false, costMicros: ai.costMicros, blocked: "AI unavailable: no keywords were invented." };
    }
    let cost = ai.costMicros;

    // Keep only keywords whose cited evidence exists in this organisation.
    const cited = new Set<number>();
    for (const k of ai.data.keywords) for (const v of k.evidenceIds) { const id = parseEvidenceId(v); if (id) cited.add(id); }
    const known = new Map((await getEvidence(db, input.organizationId, [...cited])).map((e) => [e.id, e]));

    type Row = { keyword: string; intent: (typeof INTENTS)[number]; ev: Evidence[]; signals: Record<string, number>; score: number };
    const rows = new Map<string, Row>();
    for (const k of ai.data.keywords) {
      const keyword = normalizeKeyword(k.keyword);
      if (keyword.length < 2 || keyword.split(" ").length > 8) continue;
      const ev = [...new Set(k.evidenceIds.map(parseEvidenceId).filter((v): v is number => v !== null))]
        .map((id) => known.get(id))
        .filter((e): e is Evidence => !!e);
      if (ev.length === 0) continue;
      const signals = observedSignals(ev);
      rows.set(keyword, { keyword, intent: k.intent, ev, signals, score: scoreSignals(signals) });
    }
    const saved = [...rows.values()].sort((a, b) => b.score - a.score);
    const ids = new Map<string, number>();
    for (const r of saved) {
      const [row] = await db
        .insert(keywords)
        .values({
          organizationId: input.organizationId,
          productId: product.id,
          keyword: r.keyword,
          intent: r.intent,
          signals: r.signals,
          score: r.score,
          evidenceIds: r.ev.map((e) => e.id),
        })
        .onConflictDoUpdate({
          target: [keywords.productId, keywords.keyword],
          set: { intent: r.intent, signals: r.signals, score: r.score, evidenceIds: r.ev.map((e) => e.id) },
        })
        .returning({ id: keywords.id });
      ids.set(r.keyword, row.id);
      await linkEntities(db, input.organizationId, { type: "product", id: product.id }, "targets_keyword", { type: "keyword", id: row.id });
    }

    // Article briefs for the three strongest keywords.
    let briefs = 0;
    let note = "";
    const top = saved.slice(0, 3);
    if (top.length) {
      const topPrompt = top
        .map((r) => `Keyword: ${r.keyword}\nEvidence:\n${evidenceForPrompt(r.ev.slice(0, 4), 400)}`)
        .join("\n\n---\n\n");
      const b = await runAI(db, {
        organizationId: input.organizationId,
        productId: product.id,
        agent: "seo",
        purpose: "Write article briefs for top keywords",
        system:
          "You write article briefs. For each keyword, give a title, an outline (section headings), the real questions from the evidence the article should answer " +
          "(cite the evidence id of each), and one call to action pointing to the product. Do not invent statistics, rankings, quotes or customer claims.",
        prompt: `${brief}\n\n${topPrompt}`,
        schema: BriefsSchema,
        maxTokens: 1800,
        signal: input.signal,
      });
      cost += b.costMicros;
      if (!b.ok) note = ` Article briefs skipped: ${aiFallbackNote(b)}`;
      else {
        for (const br of b.data.briefs) {
          const r = rows.get(normalizeKeyword(br.keyword));
          if (!r || !top.includes(r)) continue;
          const byId = new Map(r.ev.map((e) => [e.id, e]));
          const qs = br.questions
            .map((q) => ({ q: q.question, e: byId.get(parseEvidenceId(q.evidenceId) ?? -1) }))
            .filter((x): x is { q: string; e: Evidence } => !!x.e);
          const text = [
            `Article brief: ${br.title}`,
            `Target keyword: ${r.keyword}`,
            "",
            "Outline:",
            ...br.outline.map((o, i) => `${i + 1}. ${o}`),
            "",
            "Questions to answer:",
            ...(qs.length ? qs.map((x) => `- ${x.q} (${x.e.url})`) : ["- (none tied to evidence)"]),
            "",
            `Call to action: ${br.cta}`,
          ].join("\n");
          const rec = await recordFinding(db, {
            organizationId: input.organizationId,
            productId: product.id,
            agent: "seo",
            agentRunId: run.id,
            category: "keyword",
            claimType: "inference",
            title: `Article brief: ${r.keyword}`,
            detail: `${text}\n\n${SIGNAL_NOTE}`,
            evidence: r.ev,
            confidence: Math.min(75, 35 + r.score / 2),
            impact: r.score >= 60 ? "high" : "medium",
            recommendedAction: text,
          });
          const kid = ids.get(r.keyword);
          if (kid) await linkEntities(db, input.organizationId, { type: "finding", id: rec.id }, "briefs_keyword", { type: "keyword", id: kid });
          briefs++;
        }
      }
    }

    const dropped = ai.data.keywords.length - saved.length;
    return {
      summary: `Saved ${saved.length} evidence-backed keywords${dropped > 0 ? ` (${dropped} dropped: no valid evidence)` : ""}, ${briefs} article briefs. ${SIGNAL_NOTE}${note}`,
      created: saved.length + briefs,
      usedAi: true,
      costMicros: cost,
    };
  });
}
