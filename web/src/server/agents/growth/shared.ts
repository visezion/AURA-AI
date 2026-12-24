import type { Db } from "@/db";
import type { AgentKind } from "@/db/schema";
import type { IntelInput, IntelResult } from "@/server/intel/tasks";
import { withRun } from "../framework";

/** Runs a growth task inside an agent-run record and maps its result to the run's status. */
export async function runGrowthTask(
  db: Db,
  input: IntelInput,
  agent: AgentKind,
  task: string,
  fn: (run: { id: number }) => Promise<IntelResult>,
): Promise<IntelResult> {
  const result = await withRun<IntelResult>(
    db,
    { organizationId: input.organizationId, productId: input.productId, cycleId: input.cycleId, jobId: input.jobId, agent, task },
    async (run) => {
      const v = await fn(run);
      return {
        summary: v.blocked ? `${v.summary} (${v.blocked})` : v.summary,
        usedAi: v.usedAi,
        costMicros: v.costMicros,
        status: v.blocked ? "blocked" : "succeeded",
        output: { created: v.created },
        value: v,
      };
    },
  );
  return result ?? { summary: "No result.", created: 0, usedAi: false, costMicros: 0 };
}

export const notFound = (): IntelResult => ({
  summary: "Product not found.",
  created: 0,
  usedAi: false,
  costMicros: 0,
  blocked: "Product not found in this organisation.",
});

const STOP = new Set(
  "about above after again all also and any are because been before being between both but can could did does doing down during each few for from further had has have having her here him his how into its just more most not now off once only other our out over own same she should some such than that the their them then there these they this those through too under until very was were what when where which while who why will with would you your yours make makes made use using used get gets built build".split(
    " ",
  ),
);

/** Most frequent meaningful words (4+ letters) in some text, for building search queries. */
export function topWords(text: string, max: number): string[] {
  const counts = new Map<string, number>();
  for (const w of text.toLowerCase().match(/[a-z][a-z-]{3,}/g) ?? []) {
    if (STOP.has(w)) continue;
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, max).map(([w]) => w);
}

export const wordCount = (s: string): number => s.trim().split(/\s+/).filter(Boolean).length;

export function parseEvidenceId(v: number | string): number | null {
  const n = typeof v === "number" ? v : Number(String(v).replace(/^E/i, ""));
  return Number.isInteger(n) && n > 0 ? n : null;
}
