// Typed shape check: compares frontend TS types with the backend Pydantic schemas in openapi.json.
// "response": every TS key must exist on the backend model; string-literal unions must be a subset
// of the backend enum. "request": additionally every backend-required field must be in the TS type.
// Usage: node scripts/type-check.mjs   (exit 1 on any mismatch). Add new types to TYPE_MAP.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { root, spec, deref, matchClose, splitTop } from "./contract-check.mjs";

const TYPE_MAP = [
  ["src/api/types.ts", "WorkspaceChoice", "WorkspaceChoice", "response"],
  ["src/api/types.ts", "Workspace", "WorkspaceView", "response"],
  ["src/api/types.ts", "Member", "MemberView", "response"],
  ["src/api/types.ts", "Invitation", "InvitationView", "response"],
  ["src/api/types.ts", "InvitationCreated", "InvitationCreatedResponse", "response"],
  ["src/api/types.ts", "AcceptedInvitation", "AcceptedResponse", "response"],
  ["src/api/types.ts", "Identity", "IdentityPrincipal", "response"],
  ["src/api/types.ts", "EmergencyStopEntry", "StopResponse", "response"],
  ["src/api/types.ts", "GenerateResult", "GatewayResult", "response", ["route"]],
  ["src/api/types.ts", "ProductProfile", "ProfileView", "response"],
  ["src/api/types.ts", "Product", "ProductDetail", "response", ["idempotent_replay"]],
  ["src/api/types.ts", "ProductPage", "ProductPage", "response"],
  ["src/api/types.ts", "ProviderConfig", "ProviderView", "response"],
  ["src/api/types.ts", "ProviderHealth", "HealthView", "response"],
  ["src/api/types.ts", "AiPolicy", "AIPolicyView", "response"],
  ["src/api/types.ts", "ModelSpecView", "ModelSpec-Output", "response"],
  ["src/features/settings/ai/aiApi.ts", "ModelSpec", "ModelSpec-Input", "request"],
  ["src/features/settings/ai/aiApi.ts", "PresetModel", "PresetModel", "response"],
  ["src/features/settings/ai/aiApi.ts", "UrlParam", "UrlParam", "response"],
  ["src/features/settings/ai/aiApi.ts", "CatalogPreset", "ProviderPreset", "response"],
  ["src/features/settings/ai/aiApi.ts", "ProviderCatalog", "ProviderCatalog", "response"],
  ["src/features/settings/ai/aiApi.ts", "DiscoveredModel", "DiscoveredModel", "response"],
  ["src/features/settings/ai/aiApi.ts", "ProbeResult", "ProbeView", "response"],
  ["src/features/settings/ai/aiApi.ts", "AgentTarget", "AgentTarget", "response"],
  ["src/features/settings/ai/aiApi.ts", "AgentRoute", "AgentRouteView", "response"],
  ["src/features/settings/ai/aiApi.ts", "AgentEntry", "AgentDirectoryEntry", "response"],
  ["src/features/settings/ai/aiApi.ts", "ProviderCreateInput", "ProviderCreate", "request"],
  ["src/features/settings/ai/aiApi.ts", "AiPolicyInput", "AIPolicyUpdate", "request"],
  ["src/api/types.ts", "KnowledgeSource", "app__api__routes__knowledge__SourceView", "response"],
  ["src/api/types.ts", "KnowledgeHit", "SearchHit", "response"],
  ["src/features/campaigns/api.ts", "Cycle", "AutomationCycleView", "response"],
  ["src/features/settings/accessTokensApi.ts", "AccessToken", "TokenView", "response"],
  ["src/features/settings/accessTokensApi.ts", "AccessTokenCreated", "TokenCreated", "response"],
  ["src/features/settings/accessTokensApi.ts", "AccessTokenInput", "TokenCreate", "request"],
  ["src/api/types.ts", "ChannelProvider", "ProviderInfo", "response"],
  ["src/api/types.ts", "ChannelConnection", "ChannelView", "response"],
  ["src/api/types.ts", "Publication", "PublicationView", "response"],
  ["src/api/types.ts", "Engagement", "EngagementView", "response"],
  ["src/api/types.ts", "ReplyDraft", "ReplyDraft", "response"],
  ["src/api/types.ts", "SocialSummary", "SocialSummary", "response"],
  ["src/features/oversight/api.ts", "AgentRunSummary", "AgentRunSummary", "response"],
  ["src/features/oversight/api.ts", "AgentRunStat", "AgentRunStat", "response"],
  ["src/features/oversight/api.ts", "AuditEvent", "AuditEventView", "response"],
  ["src/features/oversight/api.ts", "AuditRetention", "RetentionView", "response"],
  ["src/features/oversight/api.ts", "RetentionInput", "RetentionBody", "request"],
  ["src/features/oversight/api.ts", "HealthPoint", "HealthHistoryPoint", "response"],
  ["src/features/oversight/api.ts", "HealthProviderEntry", "HealthProvider", "response"],
  ["src/features/oversight/api.ts", "WorkspaceHealth", "WorkspaceHealthView", "response"],
  ["src/features/admin/api.ts", "BusinessSummary", "BusinessSummary", "response"],
  ["src/api/types.ts", "GrowthMetric", "GrowthMetric", "response"],
  ["src/api/types.ts", "GrowthRate", "GrowthRate", "response"],
  ["src/api/types.ts", "GrowthChannel", "GrowthChannel", "response"],
  ["src/api/types.ts", "GrowthSummary", "GrowthSummary", "response"],
  ["src/features/oversight/performanceApi.ts", "AgentPerformance", "AgentPerformance", "response"],
  ["src/features/oversight/performanceApi.ts", "AgentScorecard", "AgentScorecard", "response"],
  ["src/features/oversight/performanceApi.ts", "ConsumptionMetrics", "ConsumptionMetrics", "response"],
  ["src/features/oversight/performanceApi.ts", "ModelMixEntry", "ModelMixEntry", "response"],
  ["src/features/oversight/performanceApi.ts", "QaMetrics", "QaMetrics", "response"],
  ["src/features/oversight/performanceApi.ts", "HumanMetrics", "HumanMetrics", "response"],
  ["src/features/oversight/performanceApi.ts", "DownstreamMetrics", "DownstreamMetrics", "response"],
  ["src/features/oversight/performanceApi.ts", "Trend", "Trend", "response"],
  ["src/features/oversight/performanceApi.ts", "RateTrend", "RateTrend", "response"],
  ["src/features/oversight/performanceApi.ts", "Suggestion", "Suggestion", "response"],
  ["src/features/oversight/performanceApi.ts", "TopCount", "TopCount", "response"],
  ["src/features/admin/api.ts", "TenantSummary", "TenantSummary", "response"],
  ["src/features/admin/api.ts", "UserSummary", "UserSummary", "response"],
  ["src/features/admin/api.ts", "Flag", "FlagView", "response"],
  ["src/features/admin/api.ts", "Stop", "StopView", "response"],
  ["src/features/admin/api.ts", "Health", "SystemHealth", "response"],
  ["src/features/admin/api.ts", "DeadLetter", "DeadLetter", "response"],
  ["src/features/admin/api.ts", "Announcement", "AnnouncementView", "response"],
  ["src/features/admin/api.ts", "AuditEntry", "AuditView", "response"],
  ["src/features/admin/api.ts", "MutationResult", "MutationResult", "response"],
  ["src/features/beta/betaApi.ts", "BetaConsent", "ConsentView", "response"],
  ["src/features/beta/betaApi.ts", "BetaApplication", "BetaRequestIn", "request"],
  ["src/features/beta/betaApi.ts", "BetaAccepted", "BetaAccepted", "response"],
  ["src/features/beta/betaApi.ts", "BetaRequest", "BetaRequestView", "response"],
  ["src/features/beta/betaApi.ts", "BetaRequestPage", "BetaRequestPage", "response"],
  ["src/features/beta/betaApi.ts", "BetaReviewResult", "BetaReviewResult", "response"],
  ["src/features/feedback/feedbackApi.ts", "FeedbackInput", "FeedbackCreate", "request"],
  ["src/features/feedback/feedbackApi.ts", "Feedback", "FeedbackView", "response"],
  ["src/features/feedback/feedbackApi.ts", "FeedbackMeta", "FeedbackMeta", "response"],
  ["src/features/feedback/feedbackApi.ts", "FeedbackMetaPage", "FeedbackMetaPage", "response"],
  ["src/features/feedback/feedbackApi.ts", "FeedbackStatusResult", "FeedbackStatusResult", "response"],
  ["src/features/analytics/api.ts", "Site", "SiteView", "response"],
  ["src/features/analytics/api.ts", "TrackedLink", "LinkView", "response"],
  ["src/features/analytics/api.ts", "SiteInput", "SiteCreate", "request"],
  ["src/features/analytics/api.ts", "LinkInput", "LinkCreate", "request"],
  ["src/features/announcements/AnnouncementBanner.tsx", "ActiveAnnouncement", "ActiveAnnouncement", "response"],
  ["src/features/campaigns/api.ts", "Policy", "AutomationBody", "response", ["qa_fail_threshold", "max_consecutive_failures", "lookahead_days"]],
  ["src/features/campaigns/api.ts", "CampaignInput", "app__api__routes__campaigns__CampaignCreate", "request"],
  ["src/api/types.ts", "Experiment", "ExperimentView", "response"],
  ["src/api/types.ts", "ExperimentVariant", "VariantView", "response"],
  ["src/api/types.ts", "ExperimentMetricInfo", "MetricInfo", "response"],
  ["src/api/types.ts", "ExperimentResults", "ResultsView", "response"],
  ["src/api/types.ts", "ExperimentInput", "ExperimentCreate", "request"],
  ["src/api/types.ts", "ExperimentVariantInput", "VariantInput", "request"],
  ["src/features/email/api.ts", "EmailSettingsInput", "EmailSettingsUpdate", "request"],
  ["src/features/email/api.ts", "FormInput", "FormCreate", "request"],
  ["src/features/knowledge/api.ts", "NewSource", "SourceCreate", "request"],
  ["src/features/research/api.ts", "Competitor", "CompetitorView", "response"],
  ["src/features/research/api.ts", "ResearchRun", "RunView", "response"],
  ["src/features/research/api.ts", "FindingSource", "app__api__routes__research__SourceView", "response"],
  ["src/features/research/api.ts", "Finding", "FindingView", "response"],
  ["src/features/research/api.ts", "Keyword", "KeywordView", "response"],
  ["src/features/settings/billingApi.ts", "EntitlementUsage", "EntitlementUsage", "response"],
  ["src/features/settings/billingApi.ts", "Invoice", "InvoiceView", "response"],
  ["src/features/settings/billingApi.ts", "TenantBilling", "TenantBilling", "response"],
  ["src/features/settings/billingApi.ts", "Plan", "PlanView", "response"],
  ["src/features/settings/billingApi.ts", "SupportGrant", "SupportGrant", "response"],
];

function findTypeBody(text, name) {
  const m = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?type\\s+${name}\\s*=\\s*`).exec(text);
  if (!m) return null;
  const i = m.index + m[0].length;
  if (text[i] !== "{") return null;
  return text.slice(i, matchClose(text, i) + 1);
}
function tsFields(objText) {
  const inner = objText.slice(1, -1);
  const sep = inner.includes(";") ? ";" : ",";
  const out = {};
  for (const part of splitTop(inner, sep)) {
    const m = /^(\w+)(\?)?\s*:\s*([\s\S]*)$/.exec(part.trim());
    if (m) out[m[1]] = { optional: !!m[2], type: m[3].trim() };
  }
  return out;
}
function literalUnion(typeText, fileText) {
  let t = typeText.replace(/\|\s*null/g, "").trim();
  if (/^[A-Z]\w*$/.test(t)) {
    const alias = new RegExp(`type\\s+${t}\\s*=\\s*((?:"[\\w.-]+"\\s*\\|?\\s*)+);`).exec(fileText);
    if (alias) t = alias[1];
  }
  const lits = [...t.matchAll(/"([\w.-]+)"/g)].map((x) => x[1]);
  const only = t.replace(/"[\w.-]+"/g, "").replace(/[|\s]/g, "") === "";
  return only && lits.length ? lits : null;
}
function schemaEnum(prop) {
  const p = prop.anyOf ? prop.anyOf.map(deref).find((x) => x && x.enum) : deref(prop);
  return p?.enum ?? null;
}

export function runTypeCheck() {
  const problems = [];
  for (const [file, name, schemaName, mode, ignore = []] of TYPE_MAP) {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    const body = findTypeBody(text, name);
    const schema = spec.components.schemas[schemaName];
    if (!body) { problems.push(`${file}  type ${name}: not found (update TYPE_MAP in scripts/type-check.mjs)`); continue; }
    if (!schema?.properties) { problems.push(`${file}  type ${name}: backend schema ${schemaName} not found`); continue; }
    const fields = tsFields(body);
    const line = text.slice(0, text.indexOf(body)).split("\n").length;
    for (const [k, f] of Object.entries(fields)) {
      const prop = schema.properties[k];
      if (!prop && ignore.includes(k)) continue;
      if (!prop) { problems.push(`${file}:${line}  ${name}.${k} does not exist on backend ${schemaName} (has: ${Object.keys(schema.properties).join(", ")})`); continue; }
      const lits = literalUnion(f.type, text);
      const en = schemaEnum(prop);
      if (lits && en) for (const v of lits) if (!en.includes(v)) problems.push(`${file}:${line}  ${name}.${k} value "${v}" not in backend enum (${en.join("|")})`);
    }
    if (mode === "request") for (const r of schema.required || []) if (!(r in fields)) problems.push(`${file}:${line}  ${name} lacks backend-required field "${r}" of ${schemaName}`);
  }
  return { problems, count: TYPE_MAP.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { problems, count } = runTypeCheck();
  if (problems.length) {
    console.error(`Type/shape contract check FAILED (${problems.length} problem(s)):`);
    for (const p of problems) console.error("  " + p);
    process.exit(1);
  }
  console.log(`Type/shape contract check OK: ${count} types compared with backend schemas.`);
}

