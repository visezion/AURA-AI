import type { Db } from "@/db";
import { runCommunityScout, runDirectoryScout, runSeoResearch } from "../agents/growth";
import { runCompetitorDiscovery, runCompetitorRadar, runCustomerIntel, runMarketIntel } from "../agents/intel";
import { loadOrgProduct } from "../agents/framework";
import { runOpportunityScoring } from "../agents/opportunity";
import { runStrategyStudio } from "../agents/strategy-studio";
import { runProductIntel } from "../agents/product-intel";
import { runExperimentReview } from "../agents/experiments";
import { runContentEngine, runLandingPageGenerator, runSiteMaintenance } from "../publishing";
import { runBusinessDiscovery, runInboxSync, runOutreachPlanner } from "../acquisition";
import { runCreativeAssets } from "../creative";
import { runCampaignReview } from "../autonomy/campaigns";
import { autonomyOf } from "../policy";
import { INTEL_TASK_INFO, type IntelInput, type IntelResult, type IntelTask } from "./tasks";

const RUNNERS: Record<IntelTask, (db: Db, input: IntelInput) => Promise<IntelResult>> = {
  market: runMarketIntel,
  customer: runCustomerIntel,
  competitor_discovery: runCompetitorDiscovery,
  competitor_radar: runCompetitorRadar,
  opportunity: runOpportunityScoring,
  strategy: runStrategyStudio,
  seo: runSeoResearch,
  directories: runDirectoryScout,
  community: runCommunityScout,
  product_intel: runProductIntel,
  experiments: runExperimentReview,
  content: runContentEngine,
  landing: runLandingPageGenerator,
  site_maintenance: runSiteMaintenance,
  business_discovery: runBusinessDiscovery,
  outreach: runOutreachPlanner,
  inbox: runInboxSync,
  assets: runCreativeAssets,
  campaign_review: runCampaignReview,
};

/**
 * Runs one growth-intelligence task (job "intel.run"). The gates live here, not in the pages:
 * the product must belong to the organisation, the emergency stop and pause stop everything,
 * and the autonomy level must allow the task.
 */
export async function runIntelTask(db: Db, task: IntelTask, input: IntelInput): Promise<IntelResult & { task: IntelTask }> {
  const found = await loadOrgProduct(db, input.organizationId, input.productId);
  if (!found) return { task, summary: "Product not found", created: 0, usedAi: false, costMicros: 0, blocked: "Product not found in this organization." };
  const { org } = found;
  if (org.emergencyStop) return { task, summary: "Emergency stop is on", created: 0, usedAi: false, costMicros: 0, blocked: "Emergency stop is on." };
  if (org.paused) return { task, summary: "Paused", created: 0, usedAi: false, costMicros: 0, blocked: "The organization is paused." };
  const info = INTEL_TASK_INFO[task];
  if (autonomyOf(org) < info.minAutonomy) {
    const msg = `${info.label} needs autonomy level ${info.minAutonomy} or higher.`;
    return { task, summary: msg, created: 0, usedAi: false, costMicros: 0, blocked: msg };
  }
  return { task, ...(await RUNNERS[task](db, input)) };
}
