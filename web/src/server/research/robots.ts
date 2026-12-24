import { safeFetch } from "../safe-fetch";

const AGENT = "aurabot";
const TTL_MS = 60 * 60 * 1000;

type Rule = { allow: boolean; path: string };
type Parsed = { rules: Rule[] };

/** Parses robots.txt: groups for "AuraBot" win over "*"; Disallow/Allow with longest-match, Allow wins ties. */
export function parseRobots(text: string): Parsed {
  const groups: { agents: string[]; rules: Rule[] }[] = [];
  let current: { agents: string[]; rules: Rule[] } | null = null;
  let lastWasAgent = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const field = m[1]!.toLowerCase();
    const value = m[2]!.trim();
    if (field === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if ((field === "allow" || field === "disallow") && current) {
      lastWasAgent = false;
      if (value) current.rules.push({ allow: field === "allow", path: value });
      // An empty Disallow means "allow everything"; it adds no rule.
    } else {
      lastWasAgent = false;
    }
  }
  const mine = groups.filter((g) => g.agents.includes(AGENT));
  const chosen = mine.length ? mine : groups.filter((g) => g.agents.includes("*"));
  return { rules: chosen.flatMap((g) => g.rules) };
}

function matches(pattern: string, path: string): number {
  // Supports * wildcards and a trailing $ anchor. Returns the pattern length when matching, else -1.
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const re = new RegExp("^" + body.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + (anchored ? "$" : ""));
  return re.test(path) ? body.length : -1;
}

export function isAllowedByRobots(parsed: Parsed, pathAndQuery: string): boolean {
  let best = -1;
  let allowed = true;
  for (const r of parsed.rules) {
    const len = matches(r.path, pathAndQuery);
    if (len < 0) continue;
    if (len > best || (len === best && r.allow)) {
      best = len;
      allowed = r.allow;
    }
  }
  return allowed;
}

const cache = new Map<string, { parsed: Parsed | "deny"; expires: number }>();
export function clearRobotsCache(): void {
  cache.clear();
}

/** Whether AuraBot may fetch this URL. Missing robots.txt (4xx) allows; 5xx, errors and timeouts disallow. */
export async function robotsAllows(rawUrl: string, signal?: AbortSignal): Promise<boolean> {
  const url = new URL(rawUrl);
  const origin = url.origin;
  let entry = cache.get(origin);
  if (!entry || entry.expires < Date.now()) {
    let parsed: Parsed | "deny";
    try {
      const res = await safeFetch(`${origin}/robots.txt`, { signal, accept: "text/plain,*/*;q=0.5" });
      if (res.status >= 500) parsed = "deny";
      else if (res.status >= 400) parsed = { rules: [] };
      else parsed = res.contentType === "text/html" && /<html/i.test(res.text.slice(0, 500)) ? { rules: [] } : parseRobots(res.text);
    } catch (e) {
      // A server that answers with a non-text type has no usable robots.txt; anything else (timeout, DNS, network) is a no.
      parsed = e instanceof Error && e.message.startsWith("Unsupported content type") ? { rules: [] } : "deny";
    }
    entry = { parsed, expires: Date.now() + TTL_MS };
    cache.set(origin, entry);
  }
  if (entry.parsed === "deny") return false;
  return isAllowedByRobots(entry.parsed, url.pathname + url.search);
}
