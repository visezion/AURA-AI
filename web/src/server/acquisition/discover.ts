import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db";
import { businesses, findings, suppressions, type Business } from "@/db/schema";
import { runAI } from "../ai/gateway";
import { untrustedBlock } from "../ai/untrusted";
import { loadOrgProduct, productBrief, withRun } from "../agents/framework";
import { aiFallbackNote, aiIsDown, boundedList, boundedText, errMessage, throwIfAborted } from "../agents/util";
import { recordDecision } from "../autonomy/decisions";
import { normalizeForQuote } from "../intel/findings";
import { PermanentError } from "../jobs/worker";
import { researchFetchJson } from "../research/http";
import type { IntelInput, IntelResult } from "../intel/tasks";
import { classifyBusinessEmail, extractRoleEmails, hostOf, normalizeCountry, originOf } from "./contacts";
import { AI_CRITERIA, QualifySchema, capAiScores, complianceScore, costScore, evidenceQuality, statusFor, weightedScore } from "./qualify";
import { blockedCountriesOf, settingsOf } from "./settings";
import { acceptContactHint, verifyImportedEvidence, type ImportedCandidate } from "./import";
import { fetchSitePage, type SitePage } from "./web";

export const MAX_CANDIDATES = 10;
const MAX_WIKIDATA_QUERIES = 2;
const WIKIDATA_URL = "https://query.wikidata.org/sparql";

/** Wikidata classes AURA may query (a fixed list: the model only chooses among these). */
export const WIKIDATA_KINDS: Record<string, { qid: string; label: string; industry: string; pattern: RegExp }> = {
  university: { qid: "Q3918", label: "universities", industry: "Higher education", pattern: /universit|student|academ|education|campus|course/i },
  municipality: { qid: "Q15284", label: "municipalities", industry: "Local government", pattern: /municipal|city|cities|council|public sector|government|citizen/i },
  software_company: { qid: "Q1058914", label: "software companies", industry: "Software and IT services", pattern: /software|it service|agency|developer|saas|msp|integrator|devops/i },
  hospital: { qid: "Q16917", label: "hospitals", industry: "Healthcare", pattern: /hospital|health|clinic|patient/i },
  nonprofit: { qid: "Q163740", label: "nonprofit organisations", industry: "Nonprofit", pattern: /nonprofit|non-profit|charit|ngo|volunteer/i },
  library: { qid: "Q28564", label: "public libraries", industry: "Libraries", pattern: /librar/i },
  school: { qid: "Q3914", label: "schools", industry: "Education", pattern: /school|teacher|k-12/i },
  research_institute: { qid: "Q31855", label: "research institutes", industry: "Research", pattern: /research|laborator|institute|scien/i },
};

export type Candidate = {
  name: string;
  website: string;
  industry: string;
  country: string;
  discoveredBy: string;
  kind: Business["kind"];
  /** Evidence already known from the source (quotes verbatim from that source). */
  evidence: Business["evidence"];
};

type Evidence = Business["evidence"];

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const delayMs = () => Number(process.env.AURA_POLITE_DELAY_MS ?? 300);

/* ----------------------------- sources ----------------------------- */

type SparqlResult = { results?: { bindings?: Record<string, { value?: string }>[] } };

export async function wikidataCandidates(kindKey: string, offset: number, signal?: AbortSignal): Promise<Candidate[]> {
  const k = WIKIDATA_KINDS[kindKey];
  if (!k) return [];
  const query = `SELECT ?org ?orgLabel ?site ?cc WHERE { ?org wdt:P31 wd:${k.qid}; wdt:P856 ?site. OPTIONAL { ?org wdt:P17 ?c. ?c wdt:P297 ?cc. } SERVICE wikibase:label { bd:serviceParam wikibase:language "en". } } LIMIT 30 OFFSET ${Math.max(0, Math.floor(offset))}`;
  const data = await researchFetchJson<SparqlResult>(`${WIKIDATA_URL}?${new URLSearchParams({ query, format: "json" })}`, {
    headers: { Accept: "application/sparql-results+json" },
    signal,
    timeoutMs: 25_000,
  });
  const out: Candidate[] = [];
  for (const b of data.results?.bindings ?? []) {
    const name = b.orgLabel?.value?.trim();
    const site = b.site?.value?.trim();
    if (!name || !site || /^Q\d+$/.test(name) || !hostOf(site)) continue;
    out.push({ name: name.slice(0, 160), website: originOf(site) ?? site, industry: k.industry, country: normalizeCountry(b.cc?.value ?? "", hostOf(site)), discoveredBy: `wikidata:${kindKey}`, kind: "customer", evidence: [] });
  }
  return out;
}

type GhRepo = { html_url: string; description?: string | null; pushed_at?: string | null; owner: { login: string; type: string } };
type GhOrg = { name?: string | null; blog?: string | null; location?: string | null };

export async function githubCandidates(query: string, signal?: AbortSignal): Promise<Candidate[]> {
  const headers: Record<string, string> = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  if (process.env.GITHUB_TOKEN?.trim()) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN.trim()}`;
  const found = await researchFetchJson<{ items?: GhRepo[] }>(
    `https://api.github.com/search/repositories?${new URLSearchParams({ q: `${query} in:description`, sort: "stars", order: "desc", per_page: "10" })}`,
    { headers, signal },
  );
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const repo of found.items ?? []) {
    if (out.length >= 4) break;
    if (repo.owner.type !== "Organization" || seen.has(repo.owner.login) || !repo.description?.trim()) continue;
    seen.add(repo.owner.login);
    try {
      const org = await researchFetchJson<GhOrg>(`https://api.github.com/orgs/${encodeURIComponent(repo.owner.login)}`, { headers, signal });
      const site = (org.blog ?? "").trim();
      if (!site || !hostOf(site)) continue;
      out.push({
        name: (org.name || repo.owner.login).slice(0, 160),
        website: originOf(site) ?? site,
        industry: "",
        country: normalizeCountry("", hostOf(site)),
        discoveredBy: "github",
        kind: "customer",
        evidence: [{ url: repo.html_url, quote: repo.description.trim().slice(0, 300), source: "github", date: repo.pushed_at ?? undefined }],
      });
    } catch {
      // One organisation failing must not stop discovery.
    }
  }
  return out;
}

const FindingOrgs = z.object({
  organisations: boundedList(z.object({ findingId: z.number().int(), name: boundedText(160), website: z.string().max(200).default("") }), 10),
});

async function findingCandidates(
  db: Db,
  org: { id: number; productId: number },
  call: (system: string, prompt: string) => Promise<z.infer<typeof FindingOrgs> | null>,
): Promise<Candidate[]> {
  const rows = await db
    .select()
    .from(findings)
    .where(and(eq(findings.organizationId, org.id), inArray(findings.category, ["demand", "pain", "alternative_request"]), ne(findings.status, "dismissed")))
    .orderBy(desc(findings.createdAt))
    .limit(30);
  const usable = rows.filter((f) => f.productId === org.productId || f.productId === null).filter((f) => f.quote.trim().length >= 12);
  if (usable.length === 0) return [];
  const answer = await call(
    "From public findings, list organisations (companies, universities, agencies, public bodies - never individuals) that are explicitly NAMED in the finding text and show a need related to the product. " +
      "Give a website only when it is written in the finding text; never guess a website. Reply as JSON {\"organisations\":[{\"findingId\",\"name\",\"website\"}]}.",
    usable.map((f) => `F${f.id}: ${f.title}\n${untrustedBlock(`finding ${f.id}`, `${f.detail}\n${f.quote}`.slice(0, 700))}`).join("\n\n"),
  );
  const out: Candidate[] = [];
  for (const o of answer?.organisations ?? []) {
    const f = usable.find((x) => x.id === o.findingId);
    if (!f) continue;
    const text = `${f.title}\n${f.detail}\n${f.quote}`.toLowerCase();
    const host = hostOf(o.website);
    if (!host || !text.includes(host.replace(/^www\./, ""))) continue;
    out.push({
      name: o.name,
      website: originOf(o.website) ?? o.website,
      industry: "",
      country: normalizeCountry("", host),
      discoveredBy: "findings",
      kind: "customer",
      evidence: [{ url: f.sourceUrl, quote: f.quote.slice(0, 300), source: "discussion", date: f.sourceDate?.toISOString() }],
    });
  }
  return out;
}

/* ----------------------------- site inspection ----------------------------- */

export type SiteInfo = {
  pages: SitePage[];
  contactChannel: string;
  contactType: Business["contactType"];
};

export function sameOriginLinks(page: SitePage, origin: string): string[] {
  const out: string[] = [];
  for (const m of page.html.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"'#]+)["']/gi)) {
    try {
      const u = new URL(m[1]!, page.url);
      if (u.origin === origin) out.push(u.toString());
    } catch {
      // ignore unparsable links
    }
  }
  return out;
}

/** Home, contact and about pages of the organisation's own site, and the public contact channel they publish. */
export async function inspectSite(website: string, signal?: AbortSignal): Promise<SiteInfo | null> {
  const origin = originOf(website);
  const host = hostOf(website);
  if (!origin || !host) return null;
  const home = await fetchSitePage(origin, signal);
  if (!home) return null;
  const pages = [home];
  const links = sameOriginLinks(home, new URL(home.url).origin);
  const pick = (re: RegExp, fallback: string) => links.find((l) => re.test(new URL(l).pathname)) ?? `${origin}${fallback}`;
  for (const url of [...new Set([pick(/contact/i, "/contact"), pick(/about/i, "/about")])]) {
    if (signal?.aborted) break;
    await sleep(delayMs());
    const p = await fetchSitePage(url, signal);
    if (p && !pages.some((x) => x.url === p.url)) pages.push(p);
  }
  let email = "";
  for (const p of pages) {
    const found = extractRoleEmails(p.html, host);
    if (found.length) {
      email = found[0]!;
      break;
    }
  }
  if (email && classifyBusinessEmail(email, host).ok) return { pages, contactChannel: email, contactType: "role_email" };
  const form = pages.find((p) => /<form\b/i.test(p.html) && /<textarea\b/i.test(p.html) && /contact|about/i.test(new URL(p.url).pathname));
  if (form) return { pages, contactChannel: form.url, contactType: "contact_form" };
  for (const p of pages) {
    const partner = sameOriginLinks(p, new URL(p.url).origin).find((l) => /partner|reseller/i.test(new URL(l).pathname));
    if (partner) return { pages, contactChannel: partner, contactType: "partner_program" };
  }
  return { pages, contactChannel: "", contactType: "none" };
}

/** Quotes the model returned that really appear in the given page texts (verbatim after normalisation). */
export function verifyQuotes(quotes: string[], pages: Pick<SitePage, "url" | "text" | "fetchedAt">[]): Evidence {
  const out: Evidence = [];
  for (const raw of quotes) {
    const q = normalizeForQuote(raw);
    if (q.length < 12) continue;
    const page = pages.find((p) => normalizeForQuote(p.text).includes(q));
    if (page && !out.some((e) => normalizeForQuote(e.quote) === q)) out.push({ url: page.url, quote: raw.trim().slice(0, 300), source: "website", date: page.fetchedAt.toISOString() });
  }
  return out.slice(0, 3);
}

/* ----------------------------- the run ----------------------------- */

const QuoteAnswer = QualifySchema.extend({ quotes: boundedList(z.string().max(320), 3) });

export async function runBusinessDiscovery(db: Db, input: IntelInput & { imported?: ImportedCandidate[] }): Promise<IntelResult> {
  const ctx = await loadOrgProduct(db, input.organizationId, input.productId);
  if (!ctx) throw new PermanentError("Product not found");
  const { org, product } = ctx;

  const result = await withRun<IntelResult>(
    db,
    { organizationId: org.id, productId: product.id, cycleId: input.cycleId, jobId: input.jobId, agent: "sales", task: input.imported ? "Check and qualify researched organisations" : "Discover and qualify businesses from public sources" },
    async () => {
      let cost = 0;
      let usedAi = false;
      let aiOk = true;
      const notes: string[] = [];
      const brief = await productBrief(db, org.id, product);

      async function ask<T>(purpose: string, system: string, prompt: string, schema: z.ZodType<T>): Promise<T | null> {
        if (!aiOk) return null;
        const ai = await runAI(db, { organizationId: org.id, productId: product.id, agent: "sales", purpose, system, prompt, schema, maxTokens: 1500, temperature: 0.2, signal: input.signal });
        cost += ai.costMicros;
        if (ai.ok) {
          usedAi = true;
          return ai.data;
        }
        if (aiIsDown(ai)) {
          aiOk = false;
          notes.push(aiFallbackNote(ai));
        }
        return null;
      }

      const candidates: Candidate[] = [];

      if (input.imported) {
        // Organisations from outside research: keep only quotes that really appear on their cited page.
        let dropped = 0;
        for (const c of input.imported) {
          throwIfAborted(input.signal);
          const v = await verifyImportedEvidence(c.evidence, input.signal);
          dropped += v.dropped;
          candidates.push({ ...c, evidence: v.kept });
        }
        if (dropped) notes.push(`${dropped} research quote(s) could not be found on their cited page and were dropped.`);
      } else {
        // 1. Wikidata (at most two queries): kinds that match the product's audience.
        const audienceText = `${product.audience} ${product.description} ${product.tagline}`;
        const kindKeys = Object.keys(WIKIDATA_KINDS);
        const chosen = await ask(
          "choose organisation kinds",
          `Choose up to ${MAX_WIKIDATA_QUERIES} kinds of organisation that plausibly need the product, from this list only: ${kindKeys.join(", ")}. Reply as JSON {"kinds":[...]}.`,
          `${untrustedBlock("product knowledge", brief)}`,
          z.object({ kinds: z.array(z.string()).max(4) }),
        );
        let kinds = (chosen?.kinds ?? []).filter((k) => k in WIKIDATA_KINDS);
        if (kinds.length === 0) kinds = kindKeys.filter((k) => WIKIDATA_KINDS[k]!.pattern.test(audienceText));
        for (const kind of [...new Set(kinds)].slice(0, MAX_WIKIDATA_QUERIES)) {
          throwIfAborted(input.signal);
          try {
            const done = await db.select({ id: businesses.id }).from(businesses).where(and(eq(businesses.organizationId, org.id), eq(businesses.discoveredBy, `wikidata:${kind}`)));
            candidates.push(...(await wikidataCandidates(kind, done.length, input.signal)));
          } catch (e) {
            notes.push(`Wikidata (${kind}): ${errMessage(e).slice(0, 120)}`);
          }
        }

        // 2. GitHub organisations whose repositories discuss the problem.
        const problem = (product.tagline || product.description || product.name).replace(/\s+/g, " ").slice(0, 80);
        try {
          candidates.push(...(await githubCandidates(problem, input.signal)));
        } catch (e) {
          notes.push(`GitHub: ${errMessage(e).slice(0, 120)}`);
        }

        // 3. Organisations named in public discussions already collected as evidence.
        try {
          candidates.push(
            ...(await findingCandidates(db, { id: org.id, productId: product.id }, (system, prompt) => ask("organisations named in findings", system, prompt, FindingOrgs))),
          );
        } catch (e) {
          notes.push(`Findings: ${errMessage(e).slice(0, 120)}`);
        }
      }

      // Dedupe by host; skip known and suppressed domains.
      const known = new Set((await db.select({ k: businesses.dedupeKey }).from(businesses).where(and(eq(businesses.organizationId, org.id), eq(businesses.productId, product.id)))).map((r) => r.k));
      const suppressedDomains = new Set(
        (await db.select({ v: suppressions.value }).from(suppressions).where(eq(suppressions.organizationId, org.id))).filter((r) => r.v.startsWith("@")).map((r) => r.v.slice(1)),
      );
      const fresh = new Map<string, Candidate>();
      for (const c of candidates) {
        const host = hostOf(c.website);
        if (!host || known.has(host) || suppressedDomains.has(host)) continue;
        const prev = fresh.get(host);
        if (prev) prev.evidence.push(...c.evidence);
        else fresh.set(host, c);
      }

      const blocked = blockedCountriesOf(settingsOf(org));
      let created = 0;
      let verified = 0;
      for (const [host, cand] of fresh) {
        if (created >= (input.imported ? input.imported.length : MAX_CANDIDATES)) break;
        throwIfAborted(input.signal);
        await sleep(delayMs());
        const site = await inspectSite(cand.website, input.signal);
        if (!site) continue;
        const hint = (cand as ImportedCandidate).contactHint;
        if (hint && site.contactType !== "role_email") {
          const accepted = await acceptContactHint(hint, host, input.signal);
          if (accepted && (site.contactType === "none" || accepted.contactType === "role_email")) Object.assign(site, accepted);
        }

        // One AI call: pick verbatim quotes from the organisation's own pages and score the AI criteria.
        const siteText = site.pages.map((p) => `Page ${p.url}:\n${p.text.slice(0, 3500)}`).join("\n\n");
        const answer = await ask(
          `qualify ${host}`,
          "Judge whether this organisation plausibly needs the product, using ONLY the evidence given. " +
            "Pick up to 3 quotes copied word for word from the organisation's own pages that show a need related to the product (quotes must be verbatim; none if nothing fits). " +
            "Score relevance, need, intent (buying intent actually stated), industry, value and conversion from 0-100 with a one-sentence reason each. Never invent demand or intent: weak evidence means low scores. " +
            'Reply as JSON {"relevance":{"value","reason"},"need":{...},"intent":{...},"industry":{...},"value":{...},"conversion":{...},"approach":"one sentence","quotes":["..."]}.',
          `${untrustedBlock("product knowledge", brief)}\n\nOrganisation: ${cand.name} (${cand.industry || "industry unknown"}, ${cand.country || "country unknown"})\n` +
            (cand.evidence.length ? `Public evidence:\n${cand.evidence.map((e) => `- ${e.url}: "${e.quote}"`).join("\n")}\n` : "") +
            untrustedBlock(`${host} website`, siteText),
          QuoteAnswer,
        );
        const ownQuotes = answer ? verifyQuotes(answer.quotes, site.pages) : [];
        const evidence: Evidence = [...cand.evidence, ...ownQuotes];
        const ev = evidenceQuality(evidence);
        const quoteCount = evidence.filter((e) => e.quote.trim().length >= 12).length;
        const noAi = { value: 0, reason: "Not scored: no AI model was available." };
        const rawAi = Object.fromEntries(AI_CRITERIA.map((k) => [k, answer ? answer[k] : noAi])) as Record<(typeof AI_CRITERIA)[number], { value: number; reason: string }>;
        const capped = capAiScores(rawAi, ev.value, quoteCount);
        const qualification: Business["qualification"] = {
          ...capped,
          evidence: ev,
          compliance: complianceScore(site.contactType, cand.country, blocked),
          cost: costScore(site.contactType),
        };
        const score = weightedScore(qualification);
        // Research quotes reaching this point were re-checked word for word on their cited page.
        const researchQuotes = cand.discoveredBy === "research import" ? cand.evidence.length : 0;
        const autoVerify = (org.autonomyLevel ?? 0) >= 5 && (ownQuotes.length > 0 || researchQuotes > 0);
        const verification: Business["verification"] = autoVerify ? "verified" : "unverified";
        const rows = await db
          .insert(businesses)
          .values({
            organizationId: org.id,
            productId: product.id,
            name: cand.name,
            website: cand.website,
            industry: cand.industry,
            country: cand.country,
            kind: cand.kind,
            requirements: answer ? (answer.need.reason ?? "").slice(0, 500) : "",
            evidence,
            contactChannel: site.contactChannel,
            contactType: site.contactType,
            qualification,
            score,
            recommendedApproach: answer?.approach ?? "",
            verification,
            status: statusFor(score, verification, "new"),
            discoveredBy: cand.discoveredBy,
            dedupeKey: host,
          })
          .onConflictDoNothing()
          .returning({ id: businesses.id, status: businesses.status });
        if (!rows[0]) continue;
        created++;
        if (autoVerify) {
          verified++;
          await recordDecision(db, {
            organizationId: org.id,
            productId: product.id,
            actor: "autopilot",
            category: "business_discovery",
            action: "business.verify",
            subjectType: "business",
            subjectId: rows[0].id,
            rationale: `Auto-verified at autonomy level 5: ${ownQuotes.length} verbatim quote(s) from ${host}'s own site${researchQuotes ? `, ${researchQuotes} research quote(s) confirmed on their source page` : ""}.`,
            inputs: { score, contactType: site.contactType, quotes: ownQuotes.length },
            policyDecision: "allow",
            outcome: rows[0].status === "qualified" ? "qualified" : "verified, below the qualification score",
          });
        }
      }

      const summary =
        `Discovery: ${candidates.length} candidate(s) found, ${created} new business(es) recorded${verified ? ` (${verified} auto-verified)` : ""}.` +
        (notes.length ? ` ${notes.join(" ")}` : "");
      return { summary, output: { found: candidates.length, created, verified }, usedAi, costMicros: cost, value: { summary, created, usedAi, costMicros: cost } };
    },
  );
  return result ?? { summary: "Discovery finished.", created: 0, usedAi: false, costMicros: 0 };
}
