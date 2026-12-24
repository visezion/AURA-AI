import type { ProductSuggestion } from "@/db/schema";

/** Markdown brief of accepted suggestions for the product team. */
export function suggestionsMarkdown(productName: string, items: ProductSuggestion[], date = new Date()): string {
  const lines = [
    `# Product suggestions: ${productName}`,
    "",
    `Accepted on ${date.toISOString().slice(0, 10)}. Generated from public evidence by AURA; a person accepted each item. Nothing here has been built or changed.`,
    "",
  ];
  if (!items.length) lines.push("No accepted suggestions yet.");
  for (const s of items) {
    lines.push(
      `## ${s.title}`,
      "",
      `- Kind: ${s.kind}`,
      `- Impact: ${s.impact}`,
      `- Confidence: ${s.confidence}%`,
      `- Evidence items: ${s.evidenceCount}`,
      `- Supporting findings: ${s.findingIds.map((i) => `#${i}`).join(", ") || "none"}`,
      "",
      "**Problem**",
      "",
      s.problem,
      "",
      "**Proposal**",
      "",
      s.proposal,
      "",
    );
  }
  return lines.join("\n");
}
