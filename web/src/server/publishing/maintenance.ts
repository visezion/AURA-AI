import { and, eq, inArray, notInArray } from "drizzle-orm";
import type { Db } from "@/db";
import { linkChecks, pages, type Page } from "@/db/schema";
import { safeFetch } from "../safe-fetch";
import { loadOrgProduct } from "../agents/framework";
import { publicBase } from "../agents/util";
import { runGrowthTask, notFound } from "../agents/growth/shared";
import { recordDecision } from "../autonomy/decisions";
import type { IntelInput, IntelResult } from "../intel/tasks";
import { refreshInternalLinks } from "./links";
import { syncSearchPerformance } from "./search-performance";
import { pageMarkdown } from "./text";
import { verifyAndStore } from "./verify";

const MAX_PAGES_CHECKED = 20;
const MAX_LINKS_PER_PAGE = 15;

/** Outbound http(s) links in a page's text (Markdown links and bare addresses), without AURA's own address. */
export function outboundLinks(page: Pick<Page, "kind" | "title" | "metaDescription" | "body" | "blocks" | "faq">): string[] {
  const own = (() => {
    try {
      return new URL(publicBase()).host;
    } catch {
      return "";
    }
  })();
  const found = new Set<string>();
  for (const m of pageMarkdown(page).matchAll(/https?:\/\/[^\s<>"')\]]+[^\s<>"')\].,;:!?]/g)) {
    try {
      const u = new URL(m[0]);
      if (u.host !== own) found.add(u.toString());
    } catch {
      /* not a link */
    }
  }
  return [...found].slice(0, MAX_LINKS_PER_PAGE);
}

/** Checks one address. Pages that block automated checks (401/403/429) are not reported as broken. */
export async function checkLink(url: string, signal?: AbortSignal): Promise<{ status: number; ok: boolean; error: string }> {
  try {
    const r = await safeFetch(url, { signal, accept: "text/html,*/*;q=0.5" });
    if (r.status >= 200 && r.status < 400) return { status: r.status, ok: true, error: "" };
    if ([401, 403, 429].includes(r.status)) return { status: r.status, ok: true, error: `Could not check (HTTP ${r.status})` };
    return { status: r.status, ok: false, error: `HTTP ${r.status}` };
  } catch (err) {
    return { status: 0, ok: false, error: (err instanceof Error ? err.message : "Request failed").slice(0, 200) };
  }
}

/** Re-verifies stale pages, checks outbound links, refreshes internal links and pulls search performance. */
export async function runSiteMaintenance(db: Db, input: IntelInput): Promise<IntelResult> {
  return runGrowthTask(db, input, "seo", "Check freshness, links and search performance", async () => {
    const ctx = await loadOrgProduct(db, input.organizationId, input.productId);
    if (!ctx) return notFound();
    const published = await db
      .select()
      .from(pages)
      .where(and(eq(pages.organizationId, input.organizationId), eq(pages.productId, input.productId), eq(pages.status, "published")));
    const notes: string[] = [];
    let costed = false;

    // 1. Pages past their freshness date are verified again against today's facts.
    const stale = published.filter((p) => p.freshUntil && p.freshUntil < new Date());
    let demoted = 0;
    for (const p of stale) {
      const v = await verifyAndStore(db, input.organizationId, p.id, "seo");
      costed = true;
      if (v && !v.passed) {
        demoted++;
        await recordDecision(db, {
          organizationId: input.organizationId,
          productId: input.productId,
          actor: "seo",
          category: "website_publishing",
          action: "page.demote",
          subjectType: "page",
          subjectId: p.id,
          rationale: `"${p.title}" no longer passes verification against the current facts; moved back to draft for review.`,
          outcome: "done",
        });
      }
    }
    if (stale.length) notes.push(`${stale.length} stale page(s) re-verified, ${demoted} moved back to draft`);

    // 1b. Pages waiting in review that were never verified (e.g. experiment variants copied from a landing page).
    const unverified = (
      await db
        .select()
        .from(pages)
        .where(and(eq(pages.organizationId, input.organizationId), eq(pages.productId, input.productId), eq(pages.status, "review")))
    )
      .filter((p) => !p.verification)
      .slice(0, 3);
    let newlyPassed = 0;
    for (const p of unverified) {
      if (input.signal?.aborted) break;
      const v = await verifyAndStore(db, input.organizationId, p.id, "seo");
      costed = true;
      if (v?.passed) newlyPassed++;
    }
    if (unverified.length) notes.push(`${unverified.length} unverified page(s) checked, ${newlyPassed} passed`);

    // 2. Outbound links of live pages.
    let checked = 0;
    let broken = 0;
    const live = (await db.select().from(pages).where(and(eq(pages.organizationId, input.organizationId), eq(pages.productId, input.productId), eq(pages.status, "published")))).slice(0, MAX_PAGES_CHECKED);
    for (const p of live) {
      const urls = outboundLinks(p);
      for (const url of urls) {
        if (input.signal?.aborted) break;
        const r = await checkLink(url, input.signal);
        checked++;
        if (!r.ok) broken++;
        await db
          .insert(linkChecks)
          .values({ organizationId: input.organizationId, pageId: p.id, url, status: r.status, ok: r.ok, error: r.error })
          .onConflictDoUpdate({ target: [linkChecks.pageId, linkChecks.url], set: { status: r.status, ok: r.ok, error: r.error, checkedAt: new Date() } });
      }
      // Forget links that are no longer in the page.
      if (urls.length) await db.delete(linkChecks).where(and(eq(linkChecks.pageId, p.id), notInArray(linkChecks.url, urls)));
      else await db.delete(linkChecks).where(eq(linkChecks.pageId, p.id));
    }
    if (live.length) {
      await db.update(pages).set({ lastCheckedAt: new Date() }).where(inArray(pages.id, live.map((p) => p.id)));
      notes.push(`${checked} link(s) checked, ${broken} broken`);
    }

    // 3. Related links between live pages.
    const relinked = await refreshInternalLinks(db, input.organizationId, input.productId);
    if (relinked) notes.push(`${relinked} page(s) got new related links`);

    // 4. Search performance, when Google Search Console is connected.
    const gsc = await syncSearchPerformance(db, input.organizationId, input.productId, input.signal);
    if (gsc.state === "ok") notes.push(`Search Console: ${gsc.matched} keyword(s) updated (${gsc.clicks} clicks, ${gsc.impressions} impressions in 28 days)`);
    else if (gsc.state === "error") notes.push(`Search Console failed: ${gsc.message}`);

    return {
      summary: `${published.length} published page(s). ${notes.join("; ") || "Nothing needed attention."}.`,
      created: demoted + broken,
      usedAi: costed,
      costMicros: 0,
    };
  });
}

/** Pages whose links are broken, for the flags in the studio. */
export async function brokenLinkCounts(db: Db, organizationId: number, pageIds: number[]): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (!pageIds.length) return out;
  const rows = await db.select().from(linkChecks).where(and(eq(linkChecks.organizationId, organizationId), eq(linkChecks.ok, false), inArray(linkChecks.pageId, pageIds)));
  for (const r of rows) out.set(r.pageId, (out.get(r.pageId) ?? 0) + 1);
  return out;
}

