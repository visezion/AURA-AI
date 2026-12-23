export type Intent =
  | { kind: "navigate"; to: string; label: string }
  | { kind: "stop"; label: string }
  | { kind: "palette"; query: string; label: string };

const has = (text: string, re: RegExp) => re.test(text);

/** Strip the leading verb so "write a post about X" prefills the goal with "a post about X". */
function goalFrom(text: string): string {
  return text.replace(/^\s*(please\s+)?(can you\s+)?(write|draft|compose|generate|create|make)\s+(me\s+)?/i, "").trim() || text.trim();
}

/** Small, ordered intent table. First match wins; anything unknown opens the command palette. */
export function matchIntent(input: string): Intent | null {
  const text = input.trim();
  if (!text) return null;
  const t = text.toLowerCase();
  if (has(t, /\b(stop|pause|halt|kill)\b.*\b(autopilot|everything|agents?|publishing|all)\b|\bemergency\b/)) return { kind: "stop", label: "Open emergency stop" };
  if (has(t, /\b(connect|link|add|set ?up)\b.*\b(claude|chatgpt|openai|gpt|brain|api key|provider|anthropic)\b|\b(claude|chatgpt|openai|api key)\b/)) return { kind: "navigate", to: "/settings/connections", label: "Open AI connections" };
  if (has(t, /\b(approve|approval|approvals|review|waiting)\b/)) return { kind: "navigate", to: "/content?status=in_review", label: "Review drafts" };
  if (has(t, /\b(write|draft|post|compose|tweet|toot|generate|create (a |an |some )?(post|content|thread|article|newsletter))\b/)) {
    return { kind: "navigate", to: `/content?new=1&goal=${encodeURIComponent(goalFrom(text).slice(0, 300))}`, label: "Generate content" };
  }
  if (has(t, /\b(campaigns?|plan|strategy)\b/)) return { kind: "navigate", to: "/campaigns?new=1", label: "Plan a campaign" };
  if (has(t, /\b(competitors?|rivals?)\b/)) return { kind: "navigate", to: "/competitors", label: "Open competitor research" };
  if (has(t, /\b(seo|keywords?|search ranking)\b/)) return { kind: "navigate", to: "/seo", label: "Open SEO research" };
  if (has(t, /\b(research|market|trends?|intelligence)\b/)) return { kind: "navigate", to: "/market-intelligence", label: "Open market research" };
  if (has(t, /\b(calendar|schedule|scheduled)\b/)) return { kind: "navigate", to: "/calendar", label: "Open the calendar" };
  if (has(t, /\b(leads?|audience|contacts?|subscribers?|email list)\b/)) return { kind: "navigate", to: "/leads", label: "Open the audience" };
  if (has(t, /\b(analytics|traffic|pageviews?|results|report)\b/)) return { kind: "navigate", to: "/analytics", label: "Open analytics" };
  return { kind: "palette", query: text, label: "Search pages" };
}

export const SUGGESTIONS = ["Write a post about our latest launch", "Research competitors", "Plan a campaign", "Connect Claude"];
