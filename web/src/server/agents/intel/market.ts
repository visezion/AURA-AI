import type { Db } from "@/db";
import type { IntelInput, IntelResult } from "@/server/intel/tasks";
import { dedupeQueries, firstSentence } from "./shared";
import { runFindingsPipeline } from "./findings-pipeline";

/** Market research: demand, pains, questions, feature and alternative requests, trends and segments from public evidence. */
export function runMarketIntel(db: Db, input: IntelInput): Promise<IntelResult> {
  return runFindingsPipeline(db, input, {
    agent: "market",
    task: "Market research from public evidence",
    label: "Market research",
    categories: ["demand", "pain", "question", "feature_request", "alternative_request", "trend", "segment"],
    focus: "Find demand signals, problems, questions, requested features, requests for alternatives, trends and customer segments relevant to the product.",
    queries: (p) =>
      dedupeQueries([
        p.name,
        `alternative to ${p.name}`,
        p.tagline,
        p.description && firstSentence(p.description),
        p.audience && `${firstSentence(p.audience, 60)} problems`,
        p.tagline && `${p.tagline} alternatives`,
      ]),
  });
}

/** Customer insight: pain points, objections, frequently asked questions and the words customers use. */
export function runCustomerIntel(db: Db, input: IntelInput): Promise<IntelResult> {
  return runFindingsPipeline(db, input, {
    agent: "customer",
    task: "Customer insight from public evidence",
    label: "Customer insight",
    categories: ["pain", "question", "feature_request", "segment"],
    focus:
      "Focus on customer pain points, objections, frequently asked questions and the exact words customers use. " +
      "Prefer quotes that show how real people phrase the problem.",
    queries: (p) =>
      dedupeQueries([
        `${p.name} review`,
        p.tagline && `how to ${p.tagline.toLowerCase()}`,
        p.description && firstSentence(p.description),
        p.audience && `${firstSentence(p.audience, 60)} struggling with`,
        `alternative to ${p.name}`,
        p.name,
      ]),
  });
}
