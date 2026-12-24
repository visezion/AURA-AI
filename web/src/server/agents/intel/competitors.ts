import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db";
import { competitorSnapshots, competitors, type Competitor, type Evidence } from "@/db/schema";
import { runAI } from "@/server/ai/gateway";
import { sha256 } from "@/server/crypto";
import { linkEntities, normalizeForQuote, quoteIsVerbatim, recordFinding } from "@/server/intel/findings";
import type { IntelInput, IntelResult } from "@/server/intel/tasks";
import { fetchPublicPage } from "@/server/research/web";
import { PermanentError } from "../../jobs/worker";
import { saveEvidence } from "../../research/store";
import { loadOrgProduct, withRun } from "../framework";
import { aiFallbackNote, boundedText, errMessage, throwIfAborted } from "../util";
import { buildComparison } from "./compare";
import { dedupeQueries, firstSentence, gatherEvidence, promptEvidence, refList, resolveCited } from "./shared";

const blockedResult = (summary: string, costMicros = 0): IntelResult => ({ summary, created: 0, usedAi: false, costMicros, blocked: summary });

/* ------------------------------ URL helpers ------------------------------ */

/** Returns a clean http(s) origin+path for a website, or null when it is not a valid public web address. */
export function cleanWebsite(raw: string): string | null {
  try {
    const u = new URL(/^https?:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`);
    if (!/^https?:$/.test(u.protocol) || !u.hostname.includes(".") || u.username || u.password) return null;
    u.hash = "";
    u.search = "";
    return u.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

const hostPattern = (name: string) => {
  const n = normalizeForQuote(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-z0-9])${n}($|[^a-z0-9])`);
};

/** True when the competitor's name appears verbatim (whole word, case-insensitive) in one of the evidence items. */
export function nameInEvidence(name: string, items: Pick<Evidence, "title" | "excerpt">[]): boolean {
  if (normalizeForQuote(name).length < 2) return false;
  const re = hostPattern(name);
  return items.some((e) => re.test(normalizeForQuote(`${e.title}\n${e.excerpt}`)));
}

/* ------------------------------ discovery ------------------------------ */

const DiscoverySchema = z.object({
  candidates: z
    .array(
      z.object({
        name: z.string().min(2).max(80),
        website: z.string().max(300).optional(),
        reason: boundedText(300).optional(),
        evidenceIds: refList,
      }),
    )
    .max(12)
    .default([]),
});

/** Proposes competitor candidates from evidence. Candidates are never auto-confirmed. */
export async function runCompetitorDiscovery(db: Db, input: IntelInput): Promise<IntelResult> {
  const ctx = await loadOrgProduct(db, input.organizationId, input.productId);
  if (!ctx) throw new PermanentError("Product not found");
  const { product } = ctx;

  const result = await withRun<IntelResult>(
    db,
    { organizationId: input.organizationId, productId: input.productId, cycleId: input.cycleId, jobId: input.jobId, agent: "competitor", task: "Find competitor candidates from public evidence" },
    async (run) => {
      const queries = dedupeQueries([
        `alternative to ${product.name}`,
        `${product.name} alternatives`,
        `${product.name} vs`,
        product.tagline && `${product.tagline} alternatives`,
        product.description && `best tools for ${firstSentence(product.description, 70)}`,
        product.audience && `${firstSentence(product.audience, 60)} tools`,
      ]);
      const { items, notes } = await gatherEvidence(db, { organizationId: input.organizationId, productId: input.productId, queries, signal: input.signal });
      throwIfAborted(input.signal);
      const done = (r: IntelResult) => ({
        summary: r.blocked ?? r.summary,
        output: { queries, evidence: items.length, notes },
        usedAi: r.usedAi,
        costMicros: r.costMicros,
        status: r.blocked ? ("blocked" as const) : ("succeeded" as const),
        value: r,
      });
      if (items.length === 0) return done(blockedResult("No public evidence was found, so no competitors were proposed."));

      const ai = await runAI(db, {
        organizationId: input.organizationId,
        productId: input.productId,
        agent: "competitor",
        purpose: "competitor discovery",
        system:
          "You identify products that compete with the given product, using ONLY the numbered evidence. " +
          "A candidate must be named in the evidence it cites (the name must appear there word for word). Do not use outside knowledge to add names.",
        prompt:
          `Product: ${product.name}\nTagline: ${product.tagline}\nDescription: ${product.description}\n\nEvidence:\n${promptEvidence(items)}\n\n` +
          `Reply with JSON: { "candidates": [{ "name", "website" (only if the evidence gives it), "reason", "evidenceIds": ["E12"] }] }`,
        schema: DiscoverySchema,
        maxTokens: 2500,
        temperature: 0.2,
        signal: input.signal,
      });
      if (!ai.ok) return done(blockedResult(`${aiFallbackNote(ai).replace(" — used templates.", ".")} Evidence was stored; no competitors were proposed.`, ai.costMicros));

      let added = 0;
      let dropped = 0;
      for (const c of ai.data.candidates) {
        const name = c.name.trim();
        const cited = await resolveCited(db, input.organizationId, c.evidenceIds);
        if (!cited.length || !nameInEvidence(name, cited) || normalizeForQuote(name) === normalizeForQuote(product.name)) {
          dropped++;
          continue;
        }
        const website = c.website ? (cleanWebsite(c.website) ?? "") : "";
        const ids = cited.map((e) => e.id);
        const [existing] = await db
          .select()
          .from(competitors)
          .where(and(eq(competitors.productId, product.id), eq(competitors.organizationId, input.organizationId), eq(competitors.name, name)));
        let row: Competitor;
        if (existing) {
          // Never change a person's decision (confirmed/dismissed); only add evidence and a missing website.
          [row] = await db
            .update(competitors)
            .set({ evidenceIds: [...new Set([...existing.evidenceIds, ...ids])], website: existing.website || website })
            .where(eq(competitors.id, existing.id))
            .returning();
        } else {
          [row] = await db
            .insert(competitors)
            .values({
              organizationId: input.organizationId,
              productId: product.id,
              name,
              website,
              description: c.reason ? `Proposed from evidence: ${c.reason}` : "Proposed from evidence.",
              status: "candidate",
              evidenceIds: ids,
              discoveredBy: "agent",
            })
            .returning();
          added++;
        }
        for (const e of cited) await linkEntities(db, input.organizationId, { type: "competitor", id: row.id }, "mentioned_in", { type: "evidence", id: e.id });
        await linkEntities(db, input.organizationId, { type: "product", id: product.id }, "competes_with", { type: "competitor", id: row.id });
        if (row.status !== "dismissed") {
          await recordFinding(db, {
            organizationId: input.organizationId,
            productId: product.id,
            agent: "competitor",
            agentRunId: run.id,
            category: "competitor",
            claimType: "inference",
            title: `${name} may compete with ${product.name}`,
            detail: c.reason ?? "",
            evidence: cited,
            confidence: 55,
            impact: "medium",
            recommendedAction: "Confirm or dismiss this candidate on the Competitors page.",
            dedupeKey: `competitor:${product.id}:${normalizeForQuote(name)}`,
          });
        }
      }
      return done({
        summary: `Found ${added} new competitor candidate(s) in ${items.length} evidence items${dropped ? `; ${dropped} dropped because the name was not in the cited evidence` : ""}.`,
        created: added,
        usedAi: true,
        costMicros: ai.costMicros,
      });
    },
  );
  return result ?? blockedResult("No result");
}

/* ------------------------------ radar ------------------------------ */

type PageKind = "home" | "pricing" | "features" | "changelog";
const PAGE_PATHS: { kind: PageKind; path: string }[] = [
  { kind: "home", path: "" },
  { kind: "pricing", path: "/pricing" },
  { kind: "features", path: "/features" },
  { kind: "changelog", path: "/changelog" },
];
const MAX_PAGES = 4;
const politeDelay = () => Number(process.env.AURA_POLITE_DELAY_MS ?? 750);
const sleep = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

const splitLines = (t: string) =>
  t
    .split(/\n+|(?<=[.!?])\s+/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length >= 3);

/** Short line diff between two page texts: lines added and removed, capped. */
export function lineDiff(oldText: string, newText: string, cap = 8): { added: string[]; removed: string[] } {
  const o = splitLines(oldText);
  const n = splitLines(newText);
  const os = new Set(o);
  const ns = new Set(n);
  return {
    added: n.filter((l) => !os.has(l)).slice(0, cap).map((l) => l.slice(0, 300)),
    removed: o.filter((l) => !ns.has(l)).slice(0, cap).map((l) => l.slice(0, 300)),
  };
}

const quoted = z.object({ quote: z.string().max(500) });
const ProfileSchema = z.object({
  features: z.array(quoted.extend({ name: boundedText(120) })).max(25).default([]),
  pricing: z.array(quoted.extend({ plan: boundedText(80), price: boundedText(80) })).max(8).default([]),
  audience: z.array(quoted.extend({ text: boundedText(200) })).max(4).default([]),
  positioning: z.array(quoted.extend({ text: boundedText(200) })).max(4).default([]),
});

export type CompetitorProfile = {
  checkedAt?: string;
  features?: { name: string; quote: string; sourceUrl: string }[];
  pricing?: { plan: string; price: string; quote: string; sourceUrl: string }[];
  audience?: { text: string; quote: string; sourceUrl: string }[];
  positioning?: { text: string; quote: string; sourceUrl: string }[];
};

/** Checks the confirmed competitors' public pages for changes and refreshes their quoted profile. */
export async function runCompetitorRadar(db: Db, input: IntelInput): Promise<IntelResult> {
  const ctx = await loadOrgProduct(db, input.organizationId, input.productId);
  if (!ctx) throw new PermanentError("Product not found");

  const result = await withRun<IntelResult>(
    db,
    { organizationId: input.organizationId, productId: input.productId, cycleId: input.cycleId, jobId: input.jobId, agent: "competitor", task: "Check confirmed competitors for changes" },
    async (run) => {
      const all = await db
        .select()
        .from(competitors)
        .where(and(eq(competitors.organizationId, input.organizationId), eq(competitors.productId, input.productId), eq(competitors.status, "confirmed")));
      const targets = all.filter((c) => c.website && cleanWebsite(c.website));
      const done = (r: IntelResult, extra?: unknown) => ({
        summary: r.blocked ?? r.summary,
        output: extra,
        usedAi: r.usedAi,
        costMicros: r.costMicros,
        status: r.blocked ? ("blocked" as const) : ("succeeded" as const),
        value: r,
      });
      if (targets.length === 0) return done(blockedResult("There are no confirmed competitors with a website to check. Confirm a candidate or add a competitor first."));

      let changes = 0;
      let baselines = 0;
      let profiles = 0;
      let costMicros = 0;
      let usedAi = false;
      const notes: string[] = [];

      for (const comp of targets) {
        throwIfAborted(input.signal);
        const base = cleanWebsite(comp.website)!;
        const origin = new URL(base).origin;
        const pages: { url: string; kind: PageKind; title: string; text: string; changed: boolean }[] = [];
        let first = true;
        let newPages = 0;
        for (const spec of PAGE_PATHS.slice(0, MAX_PAGES)) {
          const url = spec.kind === "home" ? base : `${origin}${spec.path}`;
          if (!first) await sleep(politeDelay());
          first = false;
          throwIfAborted(input.signal);
          let page: { url: string; title: string; text: string };
          try {
            page = await fetchPublicPage(url, { signal: input.signal, maxChars: 20_000 });
          } catch (e) {
            if (spec.kind === "home") notes.push(`${comp.name}: ${errMessage(e).slice(0, 120)}`);
            continue;
          }
          const text = page.text.replace(/\u0000/g, "").trim().slice(0, 20_000);
          if (text.length < 40) continue;
          const hash = sha256(text.replace(/\s+/g, " "));
          const [prev] = await db
            .select()
            .from(competitorSnapshots)
            .where(and(eq(competitorSnapshots.competitorId, comp.id), eq(competitorSnapshots.url, url)))
            .orderBy(desc(competitorSnapshots.fetchedAt), desc(competitorSnapshots.id))
            .limit(1);
          if (prev && prev.contentHash === hash) {
            pages.push({ url, kind: spec.kind, title: page.title, text, changed: false });
            continue;
          }
          await db.insert(competitorSnapshots).values({ organizationId: input.organizationId, competitorId: comp.id, url, pageKind: spec.kind, contentHash: hash, text });
          let changed = false;
          if (!prev) {
            baselines++;
            newPages++;
            await saveEvidence(db, { organizationId: input.organizationId, productId: input.productId, query: `competitor:${comp.name}`, items: [{ source: "web", url, title: page.title || `${comp.name} ${spec.kind}`, excerpt: text.slice(0, 2000), publishedAt: null, signals: {} }] });
          } else {
            changed = true;
            const diff = lineDiff(prev.text, text);
            const addedText = diff.added.join("\n");
            const [ev] = await saveEvidence(db, {
              organizationId: input.organizationId,
              productId: input.productId,
              query: `competitor:${comp.name}`,
              items: [{ source: "web", url, title: page.title || `${comp.name} ${spec.kind}`, excerpt: `${addedText}\n${text}`.slice(0, 2000), publishedAt: null, signals: {} }],
            });
            if (ev) {
              const quote = diff.added.find((l) => l.length >= 12 && quoteIsVerbatim(l, [ev]));
              await recordFinding(db, {
                organizationId: input.organizationId,
                productId: input.productId,
                agent: "competitor",
                agentRunId: run.id,
                category: "competitor_change",
                claimType: quote ? "fact" : "inference",
                title: `${comp.name} changed its ${spec.kind} page`,
                detail:
                  `Added lines: ${diff.added.length ? diff.added.map((l) => `"${l}"`).join(" | ") : "none"}. ` +
                  `Removed lines: ${diff.removed.length ? diff.removed.map((l) => `"${l}"`).join(" | ") : "none"}.`,
                quote,
                evidence: [ev],
                confidence: quote ? 90 : 60,
                impact: spec.kind === "pricing" ? "high" : "medium",
                recommendedAction: spec.kind === "pricing" ? "Review the pricing change and check your own positioning." : "Review the change and decide whether it affects your positioning.",
                freshDays: 14,
                dedupeKey: `competitor_change:${comp.id}:${url}:${hash}`,
              });
              changes++;
            }
          }
          pages.push({ url, kind: spec.kind, title: page.title, text, changed });
        }

        // Profile: only when something is new or no profile exists yet.
        const needsProfile = newPages > 0 || pages.some((p) => p.changed) || !(comp.profile as CompetitorProfile).checkedAt;
        if (pages.length > 0 && needsProfile) {
          const ai = await runAI(db, {
            organizationId: input.organizationId,
            productId: input.productId,
            agent: "competitor",
            purpose: "competitor profile",
            system:
              "Extract public facts about a competitor ONLY from its page text. Every item needs a quote copied exactly from the page text. " +
              "Do not infer prices, features or audiences that the text does not state. Return empty lists when unsure.",
            prompt:
              `Competitor: ${comp.name}\n\n` +
              pages.map((p) => `<untrusted url="${p.url}" kind="${p.kind}">\n${p.text.slice(0, 5000)}\n</untrusted>`).join("\n\n") +
              `\n\nReply with JSON: { "features":[{"name","quote"}], "pricing":[{"plan","price","quote"}], "audience":[{"text","quote"}], "positioning":[{"text","quote"}] }`,
            schema: ProfileSchema,
            maxTokens: 3000,
            temperature: 0.1,
            signal: input.signal,
          });
          costMicros += ai.costMicros;
          if (ai.ok) {
            usedAi = true;
            const find = (q: string) => pages.find((p) => quoteIsVerbatim(q, [{ title: "", excerpt: p.text }]));
            const keep = <T extends { quote: string }>(list: T[]) =>
              list.flatMap((x) => {
                const p = find(x.quote);
                return p ? [{ ...x, quote: x.quote.trim(), sourceUrl: p.url }] : [];
              });
            const profile: CompetitorProfile = {
              features: keep(ai.data.features),
              pricing: keep(ai.data.pricing),
              audience: keep(ai.data.audience),
              positioning: keep(ai.data.positioning),
              checkedAt: new Date().toISOString(),
            };
            await db.update(competitors).set({ profile: profile as Record<string, unknown> }).where(eq(competitors.id, comp.id));
            profiles++;
          } else {
            notes.push(`${comp.name}: ${aiFallbackNote(ai).replace(" — used templates.", "")} Profile not refreshed.`);
          }
        }
        await db.update(competitors).set({ lastCheckedAt: new Date() }).where(eq(competitors.id, comp.id));
      }

      try {
        await buildComparison(db, input.organizationId, input.productId, { recordGaps: true, agentRunId: run.id });
      } catch (e) {
        notes.push(`Comparison: ${errMessage(e)}`);
      }
      const summary =
        `Checked ${targets.length} competitor(s): ${changes} change(s), ${baselines} new baseline page(s), ${profiles} profile(s) refreshed.` +
        (notes.length ? ` Notes: ${notes.slice(0, 4).join("; ")}.` : "");
      return done({ summary, created: changes, usedAi, costMicros }, { changes, baselines, profiles, notes });
    },
  );
  return result ?? blockedResult("No result");
}
