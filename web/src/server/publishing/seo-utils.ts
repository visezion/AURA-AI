import type { Page } from "@/db/schema";

const STOP = new Set("about after also and are can does for from get how into not our the their this that what when where which who why will with you your use using vs best top free".split(" "));
export const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
const tokens = (s: string) => (norm(s).match(/[\p{L}\p{N}]{4,}/gu) ?? []).filter((w) => !STOP.has(w));

/** Groups keywords that share a meaningful word (union-find). Deterministic; groups of one are returned as `rest`. */
export function clusterKeywords<T extends { keyword: string }>(list: T[]): { clusters: { label: string; items: T[] }[]; rest: T[] } {
  const parent = list.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  const owner = new Map<string, number>();
  list.forEach((k, i) => {
    for (const t of new Set(tokens(k.keyword))) {
      const o = owner.get(t);
      if (o === undefined) owner.set(t, i);
      else parent[find(i)] = find(o);
    }
  });
  const groups = new Map<number, T[]>();
  list.forEach((k, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), k]));
  const clusters: { label: string; items: T[] }[] = [];
  const rest: T[] = [];
  for (const items of groups.values()) {
    if (items.length < 2) {
      rest.push(...items);
      continue;
    }
    const count = new Map<string, number>();
    for (const k of items) for (const t of new Set(tokens(k.keyword))) count.set(t, (count.get(t) ?? 0) + 1);
    const label = [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? items[0]!.keyword;
    clusters.push({ label, items });
  }
  return { clusters: clusters.sort((a, b) => b.items.length - a.items.length), rest };
}

/** True when a page (not archived or rejected) already targets this topic. */
export function isCoveredBy(pagesList: Pick<Page, "keyword" | "title" | "status">[], topic: string): boolean {
  const t = norm(topic);
  return pagesList.some((p) => p.status !== "archived" && p.status !== "rejected" && (norm(p.keyword) === t || norm(p.title).includes(t)));
}
