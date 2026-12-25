import type { Db } from "@/db";
import type { Evidence, EvidenceSource } from "@/db/schema";
import { ResearchHttpError } from "./http";
import { pageEvidence } from "./web";
import { fetchFeed } from "./rss";
import { SOURCES } from "./sources";
import { saveEvidence } from "./store";
import { researchLogins } from "./logins";
import type { EvidenceItem, ResearchLogins } from "./types";

export type CollectInput = {
  organizationId: number;
  productId: number | null;
  queries: string[];
  sources?: EvidenceSource[];
  feeds?: string[];
  pages?: string[];
  limitPerQuery?: number;
  signal?: AbortSignal;
  /** Politeness delay between outbound requests (default 300 ms). */
  delayMs?: number;
};

export type CollectResult = {
  evidence: Evidence[];
  errors: { source: string; query: string; message: string }[];
  skipped: { source: string; reason: string }[];
};

/** Hard cap on outbound requests per collectEvidence call. */
export const MAX_REQUESTS = 40;
/** Approximate outbound requests one search() makes. */
const COST: Partial<Record<EvidenceSource, number>> = { github: 2, mastodon: 3, reddit: 2 };

/** `logins`: accounts the organization already connected (see researchLogins), e.g. Bluesky. */
export function availableSources(logins: ResearchLogins = {}): { id: EvidenceSource; label: string; available: boolean; reason: string }[] {
  const list = SOURCES.map((s) => {
    const reason = s.unavailableReason(logins);
    return { id: s.id, label: s.label, available: !reason, reason };
  });
  return [
    ...list,
    { id: "rss" as const, label: "RSS / Atom feeds", available: true, reason: "" },
    { id: "web" as const, label: "Public web pages (robots.txt respected)", available: true, reason: "" },
  ];
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

const msg = (e: unknown) => (e instanceof Error ? e.message : "Unknown error").slice(0, 300);

export async function collectEvidence(db: Db, input: CollectInput): Promise<CollectResult> {
  const result: CollectResult = { evidence: [], errors: [], skipped: [] };
  const { signal } = input;
  const delay = input.delayMs ?? 300;
  const limit = input.limitPerQuery ?? 8;
  const queries = [...new Set(input.queries.map((q) => q.trim()).filter(Boolean))];
  let requests = 0;
  let first = true;
  const logins = await researchLogins(db, input.organizationId);

  const store = async (query: string, items: EvidenceItem[]) => {
    result.evidence.push(...(await saveEvidence(db, { organizationId: input.organizationId, productId: input.productId, query, items })));
  };
  /** Reserves budget and the politeness delay. False when the cap is reached or the call was aborted. */
  const take = async (cost: number): Promise<boolean> => {
    if (signal?.aborted || requests + cost > MAX_REQUESTS) return false;
    if (!first) await sleep(delay, signal);
    first = false;
    if (signal?.aborted) return false;
    requests += cost;
    return true;
  };

  const wanted = input.sources;
  for (const source of SOURCES) {
    if (wanted && !wanted.includes(source.id)) continue;
    if (!queries.length) break;
    const reason = source.unavailableReason(logins);
    if (reason) {
      result.skipped.push({ source: source.id, reason });
      continue;
    }
    for (const query of queries) {
      if (!(await take(COST[source.id] ?? 1))) {
        if (!signal?.aborted) result.skipped.push({ source: source.id, reason: `Request cap of ${MAX_REQUESTS} per run reached.` });
        break;
      }
      try {
        await store(query, await source.search(query, { limit, signal, login: logins[source.id] }));
      } catch (e) {
        result.errors.push({ source: source.id, query, message: msg(e) });
        if (e instanceof ResearchHttpError && (e.status === 429 || e.retryAfterSeconds !== undefined)) break; // rate limited: stop asking this source
      }
    }
  }

  const sourceOn = (id: EvidenceSource) => !wanted || wanted.includes(id);
  if (sourceOn("rss")) {
    for (const feed of input.feeds ?? []) {
      if (!(await take(1))) break;
      try {
        await store(feed, await fetchFeed(feed, signal));
      } catch (e) {
        result.errors.push({ source: "rss", query: feed, message: msg(e) });
      }
    }
  }
  if (sourceOn("web")) {
    for (const page of input.pages ?? []) {
      if (!(await take(2))) break; // robots.txt + the page
      try {
        await store(page, [await pageEvidence(page, { signal })]);
      } catch (e) {
        result.errors.push({ source: "web", query: page, message: msg(e) });
      }
    }
  }
  return result;
}
