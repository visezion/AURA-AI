import { and, desc, eq, gt, inArray, isNull, ne, or } from "drizzle-orm";
import type { Db } from "@/db";
import { findings, strategies } from "@/db/schema";

/**
 * Growth intelligence the cycle planner should build on: the strategy a person approved
 * (or activated) in Strategy Studio, and the strongest fresh, evidence-backed findings.
 * Returned as prompt text; findings are external material, so they are marked untrusted.
 */
export async function growthContext(db: Db, organizationId: number, productId: number): Promise<string> {
  const now = new Date();
  const [strategy] = await db
    .select()
    .from(strategies)
    .where(and(eq(strategies.organizationId, organizationId), eq(strategies.productId, productId), inArray(strategies.status, ["active", "approved"])))
    .orderBy(desc(strategies.status), desc(strategies.updatedAt))
    .limit(1);
  const top = await db
    .select()
    .from(findings)
    .where(
      and(
        eq(findings.organizationId, organizationId),
        eq(findings.productId, productId),
        ne(findings.status, "dismissed"),
        ne(findings.claimType, "hypothesis"),
        or(isNull(findings.freshUntil), gt(findings.freshUntil, now)),
      ),
    )
    .orderBy(desc(findings.status), desc(findings.confidence), desc(findings.updatedAt))
    .limit(8);

  const parts: string[] = [];
  if (strategy) {
    parts.push(
      `Approved strategy (${strategy.status}) "${strategy.title}" — follow it:\n` +
        `- Objective: ${strategy.objective}\n- Audience: ${strategy.audience}\n- Positioning: ${strategy.positioning}\n` +
        `- Channels: ${strategy.channels.map((c) => `${c.channel} (${c.why})`).join("; ") || "none listed"}`,
    );
  }
  if (top.length) {
    parts.push(
      `<untrusted source="market research findings">\n` +
        top.map((f) => `- [${f.claimType}, ${f.category}, ${f.confidence}%] ${f.title}${f.quote ? ` — "${f.quote.slice(0, 200)}"` : ""} (${f.sourceUrl || "no source"})`).join("\n") +
        `\n</untrusted>`,
    );
  }
  return parts.join("\n\n");
}
