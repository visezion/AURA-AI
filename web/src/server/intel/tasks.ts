import type { Db } from "@/db";
import type { AgentKind } from "@/db/schema";
import { enqueue } from "../jobs/queue";

/** Growth-intelligence tasks that can be queued on their own (job kind "intel.run"). */
export const INTEL_TASKS = [
  "market",
  "customer",
  "competitor_discovery",
  "competitor_radar",
  "opportunity",
  "strategy",
  "seo",
  "directories",
  "community",
  "product_intel",
  "experiments",
  "content",
  "landing",
  "site_maintenance",
  "business_discovery",
  "outreach",
  "inbox",
  "assets",
  "campaign_review",
] as const;
export type IntelTask = (typeof INTEL_TASKS)[number];

export const INTEL_TASK_INFO: Record<IntelTask, { label: string; agent: AgentKind; minAutonomy: number }> = {
  market: { label: "Market research", agent: "market", minAutonomy: 1 },
  customer: { label: "Customer insight", agent: "customer", minAutonomy: 1 },
  competitor_discovery: { label: "Find competitors", agent: "competitor", minAutonomy: 1 },
  competitor_radar: { label: "Check competitors for changes", agent: "competitor", minAutonomy: 1 },
  opportunity: { label: "Score opportunities", agent: "opportunity", minAutonomy: 1 },
  strategy: { label: "Draft a strategy", agent: "strategy", minAutonomy: 2 },
  seo: { label: "Keyword research", agent: "seo", minAutonomy: 1 },
  directories: { label: "Find directories", agent: "distribution", minAutonomy: 1 },
  community: { label: "Find community questions", agent: "community", minAutonomy: 1 },
  product_intel: { label: "Product suggestions from evidence", agent: "product_intel", minAutonomy: 1 },
  experiments: { label: "Design and review experiments", agent: "experiment", minAutonomy: 1 },
  content: { label: "Write SEO content", agent: "seo", minAutonomy: 2 },
  landing: { label: "Create landing pages", agent: "content", minAutonomy: 2 },
  site_maintenance: { label: "Check freshness and broken links", agent: "seo", minAutonomy: 1 },
  business_discovery: { label: "Discover qualified businesses", agent: "sales", minAutonomy: 1 },
  outreach: { label: "Research prospects and prepare proposals", agent: "outreach", minAutonomy: 2 },
  inbox: { label: "Read and classify replies", agent: "outreach", minAutonomy: 1 },
  assets: { label: "Create marketing assets", agent: "creative", minAutonomy: 2 },
  campaign_review: { label: "Review campaigns and pause ineffective ones", agent: "orchestrator", minAutonomy: 1 },
};

/** Common result of every intelligence task. */
export type IntelResult = {
  summary: string;
  /** Rows created or updated (findings, competitors, opportunities, keywords…). */
  created: number;
  usedAi: boolean;
  costMicros: number;
  /** Set when the task could not do its work (no AI, autonomy level, missing data); shown to the owner. */
  blocked?: string;
};

/** Input every intelligence task receives. `opportunityId` is only used by "strategy". */
export type IntelInput = {
  organizationId: number;
  productId: number;
  jobId?: number | null;
  cycleId?: number | null;
  signal?: AbortSignal;
  opportunityId?: number;
};

/**
 * Queues one intelligence task. At most one queued run per task and product per hour
 * (repeat clicks are ignored). Returns the job id, or null when one is already queued.
 */
export async function queueIntelTask(
  db: Db,
  input: { organizationId: number; productId: number; task: IntelTask; opportunityId?: number },
): Promise<number | null> {
  const hour = new Date().toISOString().slice(0, 13);
  return enqueue(
    db,
    "intel.run",
    { organizationId: input.organizationId, productId: input.productId, task: input.task, opportunityId: input.opportunityId },
    {
      organizationId: input.organizationId,
      idempotencyKey: `intel.run:${input.productId}:${input.task}:${input.opportunityId ?? ""}:${hour}`,
      timeoutSeconds: 900,
      maxAttempts: 2,
    },
  );
}
