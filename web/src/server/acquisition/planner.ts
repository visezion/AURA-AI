import { and, desc, eq, gte, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db";
import { businesses, outreachMessages, type Business, type OutreachMessage } from "@/db/schema";
import { runAI } from "../ai/gateway";
import { untrustedBlock } from "../ai/untrusted";
import { loadOrgProduct, productBrief, verifiedFactText, withRun } from "../agents/framework";
import { addDays, aiFallbackNote, aiIsDown, boundedText, throwIfAborted } from "../agents/util";
import { PermanentError } from "../jobs/worker";
import { bannedPhrases, extractNumericClaims } from "../policy";
import type { IntelInput, IntelResult } from "../intel/tasks";
import { hostOf, normalizeCountry } from "./contacts";
import { buildFooter, composeBody, wordCount } from "./message";
import { computeReadiness } from "./readiness";
import { briefQuotes, briefText, needsResearch, researchBusiness, researchTopics } from "./research";
import { FOLLOW_UP_DAYS, MAX_STEPS, RECONTACT_DAYS, blockedCountriesOf, dailyLimitOf, isSuppressed, settingsOf } from "./settings";

/** Follow-ups stay short. */
export const MAX_WORDS = 120;
/** The first message is a tailored proposal built on the prospect research. */
export const MAX_PROPOSAL_WORDS = 230;
export const MAX_SUBJECT = 60;
/** Deeper research is slow (several polite page fetches and one AI call): at most this many businesses per run. */
export const MAX_RESEARCH_PER_RUN = 8;
/** Verified businesses at or above this score are worth researching: on-topic evidence may qualify them. */
export const RESEARCH_MIN_SCORE = 30;

const DraftSchema = z.object({ subject: boundedText(120, 3), body: boundedText(1500, 20) });

/** Checks an AI draft against the outreach rules. Returns the problems (empty = acceptable). */
export function draftProblems(d: { subject: string; body: string }, allowedFacts: string, maxWords = MAX_WORDS): string[] {
  const p: string[] = [];
  if (d.subject.length > MAX_SUBJECT) p.push("subject too long");
  if (/^\s*(re|fwd?)\s*:/i.test(d.subject)) p.push("deceptive subject");
  if (wordCount(d.body) > maxWords) p.push("body too long");
  const banned = bannedPhrases(`${d.subject}\n${d.body}`);
  if (banned.length) p.push(`blocked wording: ${banned.join(", ")}`);
  const unverified = extractNumericClaims(d.body).filter((c) => !allowedFacts.includes(c.toLowerCase().trim()));
  if (unverified.length) p.push(`unverified numbers: ${unverified.join(", ")}`);
  if (/unsubscribe/i.test(d.body)) p.push("footer text belongs to the system");
  return p;
}

/** Which step is due for a business, or null. Step 2 only follows a sent, unanswered step 1 after the waiting period. */
export function nextStep(msgs: Pick<OutreachMessage, "step" | "status" | "sentAt">[], businessStatus: Business["status"], now: Date): 1 | 2 | null {
  if (msgs.length === 0) return businessStatus === "qualified" ? 1 : null;
  if (msgs.some((m) => m.step >= MAX_STEPS)) return null;
  const first = msgs.find((m) => m.step === 1);
  if (!first || first.status !== "sent" || !first.sentAt || businessStatus !== "contacted") return null;
  return now.getTime() - first.sentAt.getTime() >= FOLLOW_UP_DAYS * 86_400_000 ? 2 : null;
}

export async function runOutreachPlanner(db: Db, input: IntelInput): Promise<IntelResult> {
  const ctx = await loadOrgProduct(db, input.organizationId, input.productId);
  if (!ctx) throw new PermanentError("Product not found");
  const { org, product } = ctx;

  const result = await withRun<IntelResult>(
    db,
    { organizationId: org.id, productId: product.id, cycleId: input.cycleId, jobId: input.jobId, agent: "outreach", task: "Draft compliant B2B outreach" },
    async () => {
      const s = settingsOf(org);
      const now = new Date();
      const blockedCountries = blockedCountriesOf(s);
      const brief = await productBrief(db, org.id, product);
      let cost = 0;
      let usedAi = false;
      const notes: string[] = [];

      // 1. Deeper research. It only reads public pages and sends nothing, so it also runs while outreach is off:
      //    qualified businesses first (their proposal needs it), then those closest to qualifying (more verified
      //    evidence may lift their score). Re-scoring uses the same caps as discovery.
      let researched = 0;
      let newlyQualified = 0;
      const pool = await db
        .select()
        .from(businesses)
        .where(
          and(
            eq(businesses.organizationId, org.id),
            eq(businesses.productId, product.id),
            eq(businesses.verification, "verified"),
            eq(businesses.contactType, "role_email"),
            inArray(businesses.status, ["new", "qualified"]),
            gte(businesses.score, RESEARCH_MIN_SCORE),
          ),
        )
        .orderBy(desc(businesses.score))
        .limit(60);
      const due = pool.filter((b) => needsResearch(b, now)).sort((a, b) => Number(b.status === "qualified") - Number(a.status === "qualified") || b.score - a.score);
      // What to look for on their sites (the product's tools, formats and project words), worked out once per run.
      let terms: string[] = [];
      if (due.length) {
        const t = await researchTopics(db, { organizationId: org.id, productId: product.id, productBrief: brief }, product, input.signal);
        terms = t.terms;
        cost += t.costMicros;
      }
      for (const b of due) {
        if (researched >= MAX_RESEARCH_PER_RUN) break;
        throwIfAborted(input.signal);
        const country = normalizeCountry(b.country, hostOf(b.website));
        if (!country || blockedCountries.includes(country) || (await isSuppressed(db, org.id, b.contactChannel.toLowerCase()))) continue;
        researched++;
        const r = await researchBusiness(db, { organizationId: org.id, productId: product.id, productBrief: brief, terms }, b, input.signal);
        cost += r.costMicros;
        usedAi ||= r.usedAi;
        if (r.note) notes.push(r.note);
        if (r.rescored?.status === "qualified" && b.status !== "qualified") newlyQualified++;
        if (r.aiDown) break;
      }
      const researchLine = researched ? `${researched} organisation(s) researched${newlyQualified ? `, ${newlyQualified} newly qualified` : ""}` : "";

      // 2. Proposals and follow-ups, only when outreach is ready.
      const readiness = await computeReadiness(db, org, product.id);
      if (!readiness.ready) {
        const summary = `Outreach is off: ${readiness.blockers.slice(0, 3).join(" | ")}${researchLine ? ` (meanwhile ${researchLine})` : ""}`;
        return { summary, status: "blocked", usedAi, costMicros: cost, value: { summary, created: 0, usedAi, costMicros: cost, blocked: summary } };
      }
      const facts = `${await verifiedFactText(db, org.id, product)}\n${product.url}`;
      const cap = dailyLimitOf(s);

      const rows = await db
        .select()
        .from(businesses)
        .where(
          and(
            eq(businesses.organizationId, org.id),
            eq(businesses.productId, product.id),
            eq(businesses.verification, "verified"),
            eq(businesses.contactType, "role_email"),
            inArray(businesses.status, ["qualified", "contacted"]),
          ),
        )
        .orderBy(desc(businesses.score))
        .limit(60);
      const recentlySent = await db
        .select({ to: outreachMessages.toAddress })
        .from(outreachMessages)
        .where(and(eq(outreachMessages.organizationId, org.id), eq(outreachMessages.status, "sent"), gte(outreachMessages.sentAt, addDays(now, -RECONTACT_DAYS))));
      const contacted = new Set(recentlySent.map((r) => r.to));

      let created = 0;
      let skipped = 0;
      let waiting = 0;
      for (const b of rows) {
        if (created >= cap) break;
        throwIfAborted(input.signal);
        const msgs = await db.select().from(outreachMessages).where(and(eq(outreachMessages.businessId, b.id), eq(outreachMessages.organizationId, org.id)));
        const step = nextStep(msgs, b.status, now);
        if (!step) continue;
        const to = b.contactChannel.toLowerCase();
        const country = normalizeCountry(b.country, hostOf(b.website));
        if (!country || blockedCountries.includes(country) || (await isSuppressed(db, org.id, to)) || (step === 1 && contacted.has(to))) {
          skipped++;
          continue;
        }
        // A first proposal waits until the research above has run for this business (a later run when over the cap).
        if (step === 1 && needsResearch(b, now)) {
          waiting++;
          continue;
        }
        const prospect = b.brief;
        const first = msgs.find((m) => m.step === 1);
        const evidenceLines = b.evidence.slice(0, 3).map((e) => `- ${e.url}: "${e.quote}"`).join("\n");
        const proposal = step === 1;
        const ai = await runAI(db, {
          organizationId: org.id,
          productId: product.id,
          agent: "outreach",
          purpose: proposal ? "business proposal email" : "business follow-up email",
          system: proposal
            ? `Write an honest, tailored B2B proposal email (about 120-${MAX_PROPOSAL_WORDS} words, never more than ${MAX_PROPOSAL_WORDS}; plain text; no signature block; greeting "Hello,") from ${s.senderName} about ${product.name}. ` +
              "Structure: (1) one opening sentence saying who is writing and one specific thing you noticed about this organisation from the research; " +
              "(2) one or two sentences on a goal or challenge they state publicly, in their own terms (use the quoted material; never invent a problem); " +
              `(3) the proposal: 2 to 4 short lines starting with "- ", each saying concretely what ${product.name} would do for them, using only [verified] product facts; ` +
              "(4) one specific, low-effort next step (for example a 15-minute call or a short walkthrough tailored to them) and a line that makes it easy to say no. " +
              `No false urgency, no flattery, no guarantees, no claims beyond [verified] product facts, no numbers that are not in those facts or the quotes. Subject at most ${MAX_SUBJECT} characters, specific to them, honest, no "Re:" or "Fwd:". ` +
              'Do not add an unsubscribe line or address block; they are added automatically. Reply as JSON {"subject","body"}.'
            : `Write a short, honest, personal B2B email (at most ${MAX_WORDS} words, plain text, no signature block, no greeting beyond "Hello,") from ${s.senderName} about ${product.name}. ` +
              "Say plainly who is writing and what the product is. Mention the specific public evidence that makes it relevant to this organisation. One clear ask (for example a short reply or a 15-minute call). " +
              `No false urgency, no flattery, no claims beyond [verified] product facts, no numbers that are not in those facts. Subject at most ${MAX_SUBJECT} characters, honest, no "Re:" or "Fwd:". ` +
              `This is a short, polite follow-up to a proposal sent on ${first?.sentAt?.toISOString().slice(0, 10)}; give one new useful reason and make it easy to say no. ` +
              'Do not add an unsubscribe line or address block; they are added automatically. Reply as JSON {"subject","body"}.',
          prompt:
            `${untrustedBlock("product knowledge", brief)}\n\nOrganisation: ${b.name} (${b.industry || "industry unknown"}, ${b.website})\n` +
            `Why it is relevant: ${b.requirements || "(not stated)"}\n` +
            untrustedBlock("public evidence", evidenceLines) +
            (prospect ? `\n${untrustedBlock("prospect research (quotes verified on their own site)", briefText(prospect))}` : "") +
            (product.url ? `\nProduct link you may include: ${product.url}` : ""),
          schema: DraftSchema,
          maxTokens: proposal ? 1400 : 900,
          temperature: 0.4,
          signal: input.signal,
        });
        cost += ai.costMicros;
        if (!ai.ok) {
          notes.push(aiFallbackNote(ai));
          if (aiIsDown(ai)) break;
          continue;
        }
        usedAi = true;
        const problems = draftProblems(
          ai.data,
          `${facts}\n${b.evidence.map((e) => e.quote).join(" ")}\n${briefQuotes(prospect)}`.toLowerCase(),
          proposal ? MAX_PROPOSAL_WORDS : MAX_WORDS,
        );
        if (problems.length) {
          skipped++;
          notes.push(`${b.name}: draft rejected (${problems.join("; ")}).`);
          continue;
        }
        const [row] = await db
          .insert(outreachMessages)
          .values({
            organizationId: org.id,
            productId: product.id,
            businessId: b.id,
            step,
            toAddress: to,
            subject: ai.data.subject.trim(),
            body: ai.data.body.trim(),
            status: "draft",
            idempotencyKey: `outreach:${b.id}:${step}`,
          })
          .onConflictDoNothing({ target: outreachMessages.idempotencyKey })
          .returning({ id: outreachMessages.id });
        if (!row) continue;
        await db
          .update(outreachMessages)
          .set({ body: composeBody(ai.data.body, buildFooter({ senderName: s.senderName!.trim(), postalAddress: s.postalAddress!.trim(), website: b.website, messageId: row.id })) })
          .where(eq(outreachMessages.id, row.id));
        created++;
      }
      const summary =
        `Outreach planner: ${created} draft(s) prepared${researchLine ? `, ${researchLine}` : ""}${skipped ? `, ${skipped} skipped` : ""}` +
        `${waiting ? `, ${waiting} waiting for research in the next run` : ""}.${notes.length ? ` ${notes.slice(0, 3).join(" ")}` : ""}`;
      return { summary, usedAi, costMicros: cost, value: { summary, created, usedAi, costMicros: cost } };
    },
  );
  return result ?? { summary: "Outreach planner finished.", created: 0, usedAi: false, costMicros: 0 };
}
