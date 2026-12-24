import { z } from "zod";
import type { Db } from "@/db";
import { runAI } from "../ai/gateway";
import { extractTitle, htmlToText, safeFetch } from "../safe-fetch";
import { PermanentError } from "../jobs/worker";
import { addKnowledge, loadOrgProduct, withRun } from "./framework";
import { aiFallbackNote, errMessage, norm, throwIfAborted, type AgentInput } from "./util";

const EXPIRES_DAYS = 30;
const GENERAL_KNOWLEDGE_NOTE = "From the model's general knowledge, not live research. Verify before relying on it.";

const MarketSchema = z.object({
  facts: z.array(z.object({ statement: z.string().max(400), quote: z.string().max(600) })).max(12).default([]),
  audiences: z.array(z.object({ segment: z.string().max(200), problem: z.string().max(400) })).max(6).default([]),
  competitors: z.array(z.object({ name: z.string().max(120), positioning: z.string().max(400) })).max(6).default([]),
  trends: z.array(z.object({ trend: z.string().max(300) })).max(6).default([]),
  opportunities: z.array(z.object({ idea: z.string().max(300) })).max(6).default([]),
});

type Doc = { url: string; contentType: string; raw: string; text: string; title: string; normText: string };

function sourceUrls(productUrl: string): string[] {
  if (!productUrl) return [];
  const urls = [productUrl];
  const m = productUrl.match(/^https?:\/\/(?:www\.)?github\.com\/([^/\s#?]+)\/([^/\s#?]+)/i);
  if (m) {
    const repo = m[2]!.replace(/\.git$/i, "");
    urls.push(`https://raw.githubusercontent.com/${m[1]}/${repo}/HEAD/README.md`);
  }
  return urls;
}

function toDoc(url: string, contentType: string, raw: string): Doc {
  const isHtml = contentType === "text/html";
  const text = isHtml ? htmlToText(raw) : raw.slice(0, 20_000);
  const title = isHtml ? extractTitle(raw) : (raw.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? "");
  return { url, contentType, raw, text, title, normText: norm(text) };
}

/** Literal headings and opening paragraphs from a document; nothing is paraphrased. */
function literalFacts(doc: Doc): string[] {
  const out: string[] = [];
  const push = (s: string, min: number, max: number) => {
    const t = s.replace(/\s+/g, " ").trim();
    if (t.length >= min && t.length <= max && !out.includes(t)) out.push(t);
  };
  if (doc.contentType === "text/html") {
    for (const m of doc.raw.matchAll(/<h([1-3])[^>]*>([\s\S]*?)<\/h\1>/gi)) push(htmlToText(m[2]!), 4, 200);
    let paragraphs = 0;
    for (const m of doc.raw.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)) {
      if (paragraphs >= 4) break;
      const before = out.length;
      push(htmlToText(m[1]!), 40, 400);
      if (out.length > before) paragraphs++;
    }
  } else if (doc.contentType === "text/plain" || doc.contentType === "text/markdown") {
    for (const line of doc.raw.split(/\r?\n/)) {
      const h = line.match(/^#{1,3}\s+(.+)$/);
      if (h) push(h[1]!.replace(/[*_`[\]]/g, ""), 4, 200);
    }
    let paragraphs = 0;
    for (const block of doc.raw.split(/\r?\n\s*\r?\n/)) {
      if (paragraphs >= 4) break;
      const t = block.trim();
      if (/^(#|!|\[|<|\||```|-{3,}|\*{3,})/.test(t)) continue;
      const before = out.length;
      push(t.replace(/\s+/g, " "), 40, 400);
      if (out.length > before) paragraphs++;
    }
  }
  return out.slice(0, 8);
}

/**
 * Market Intelligence Agent. Reads the product's own pages, stores what they literally say as verified,
 * and keeps anything from model knowledge clearly marked as an assumption or recommendation.
 */
export async function runMarketResearch(db: Db, input: AgentInput) {
  const ctx = await loadOrgProduct(db, input.organizationId, input.productId);
  if (!ctx) throw new PermanentError("Product not found");
  const { product } = ctx;

  return withRun(
    db,
    { organizationId: input.organizationId, productId: input.productId, cycleId: input.cycleId, jobId: input.jobId, agent: "market", task: "Research the product and its market" },
    async (run) => {
      const notes: string[] = [];
      const docs: Doc[] = [];
      const base = { organizationId: input.organizationId, productId: input.productId, agentRunId: run.id, createdBy: "agent:market", expiresInDays: EXPIRES_DAYS };

      if (!product.url) notes.push("The product has no URL, so no live page could be read.");
      for (const url of sourceUrls(product.url)) {
        throwIfAborted(input.signal);
        try {
          const r = await safeFetch(url);
          if (r.status >= 400) {
            notes.push(`${url} answered HTTP ${r.status}.`);
            continue;
          }
          docs.push(toDoc(r.url, r.contentType, r.text));
        } catch (e) {
          notes.push(`Could not read ${url}: ${errMessage(e)}`);
        }
      }

      let sources = 0;
      for (const d of docs) {
        const id = await addKnowledge(db, {
          ...base,
          kind: "source",
          title: `Source: ${d.title || d.url}`,
          content: d.text.slice(0, 500),
          status: "verified",
          sourceUrl: d.url,
          confidence: 90,
        });
        if (id) sources++;
      }

      const counts = { verifiedFacts: 0, assumedFacts: 0, audiences: 0, problems: 0, competitors: 0, trends: 0, opportunities: 0, literalFacts: 0 };
      let usedAi = false;
      let costMicros = 0;
      let aiNote = "";

      const haveSomething = docs.length > 0 || product.description || product.tagline;
      if (haveSomething) {
        const sourceBlocks = docs
          .map((d) => `<untrusted source="${d.url}">\n${d.text.slice(0, 9000)}\n</untrusted>`)
          .join("\n\n");
        const ai = await runAI(db, {
          organizationId: input.organizationId,
          productId: input.productId,
          agent: "market",
          purpose: "market research",
          system:
            "You are a market research analyst. Extract facts ONLY from the provided source text and quote the supporting sentence verbatim. " +
            "For audiences, competitors, trends and opportunities you may use general knowledge, but be modest and do not invent figures or customers.",
          prompt:
            `Product: ${product.name}\nTagline: ${product.tagline}\nDescription: ${product.description}\nAudience: ${product.audience}\n\n` +
            `${sourceBlocks || "(No page text could be fetched.)"}\n\n` +
            `Reply with JSON: { "facts":[{"statement","quote"}], "audiences":[{"segment","problem"}], "competitors":[{"name","positioning"}], "trends":[{"trend"}], "opportunities":[{"idea"}] }. ` +
            `Each fact's "quote" must be copied exactly from a source above. Use empty arrays when unsure.`,
          schema: MarketSchema,
          maxTokens: 1800,
          temperature: 0.2,
          signal: input.signal,
        });
        costMicros += ai.costMicros;
        if (ai.ok) {
          usedAi = true;
          for (const f of ai.data.facts) {
            const q = norm(f.quote).replace(/^["'\s]+|["'\s]+$/g, "");
            const doc = q.length >= 15 ? docs.find((d) => d.normText.includes(q)) : undefined;
            const id = await addKnowledge(db, {
              ...base,
              kind: "fact",
              title: f.statement,
              content: doc ? `Quote from source: "${f.quote}"` : `Not found verbatim in the fetched text, so treated as an assumption. Claimed quote: "${f.quote}"`,
              status: doc ? "verified" : "assumption",
              sourceUrl: doc?.url ?? "",
              confidence: doc ? 85 : 40,
            });
            if (id) doc ? counts.verifiedFacts++ : counts.assumedFacts++;
          }
          for (const a of ai.data.audiences) {
            if (await addKnowledge(db, { ...base, kind: "audience", title: a.segment, content: `Problem: ${a.problem}. ${GENERAL_KNOWLEDGE_NOTE}`, status: "assumption", confidence: 40 })) counts.audiences++;
            if (await addKnowledge(db, { ...base, kind: "problem", title: a.problem, content: `Faced by: ${a.segment}. ${GENERAL_KNOWLEDGE_NOTE}`, status: "assumption", confidence: 40 })) counts.problems++;
          }
          for (const c of ai.data.competitors) {
            if (await addKnowledge(db, { ...base, kind: "competitor", title: c.name, content: `${c.positioning}. ${GENERAL_KNOWLEDGE_NOTE}`, status: "assumption", confidence: 35 })) counts.competitors++;
          }
          for (const t of ai.data.trends) {
            if (await addKnowledge(db, { ...base, kind: "trend", title: t.trend, content: GENERAL_KNOWLEDGE_NOTE, status: "assumption", confidence: 35 })) counts.trends++;
          }
          for (const o of ai.data.opportunities) {
            if (await addKnowledge(db, { ...base, kind: "opportunity", title: o.idea, content: `AI suggestion. ${GENERAL_KNOWLEDGE_NOTE}`, status: "recommendation", confidence: 50 })) counts.opportunities++;
          }
        } else {
          aiNote = aiFallbackNote(ai).replace("used templates", "extracted literal text only");
        }
      } else {
        aiNote = "Nothing to analyse: no page text and no product description.";
      }

      if (!usedAi) {
        for (const d of docs) {
          for (const text of literalFacts(d)) {
            const id = await addKnowledge(db, {
              ...base,
              kind: "fact",
              title: text.slice(0, 200),
              content: `Literal text from ${d.url}.`,
              status: "verified",
              sourceUrl: d.url,
              confidence: 80,
            });
            if (id) counts.literalFacts++;
          }
        }
      }

      const parts = [
        docs.length ? `Read ${docs.length} page(s): ${docs.map((d) => d.url).join(", ")}.` : "No page could be read.",
        usedAi
          ? `AI extracted ${counts.verifiedFacts} verified fact(s) (quote found verbatim in the page) and ${counts.assumedFacts} assumption(s) (quote not found). ` +
            `Stored ${counts.audiences} audience segment(s), ${counts.competitors} competitor(s), ${counts.trends} trend(s) and ${counts.opportunities} opportunit(ies) from model knowledge as assumptions or recommendations, not verified research.`
          : `${aiNote || "No AI model available."} Stored ${counts.literalFacts} literal fact(s) from page headings and opening paragraphs. Competitor and trend research needs an AI model.`,
        ...notes,
      ];
      return {
        summary: parts.join(" "),
        output: { sources: docs.map((d) => d.url), newSources: sources, ...counts, notes },
        usedAi,
        costMicros,
      };
    },
  );
}
