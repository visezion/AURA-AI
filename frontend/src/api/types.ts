export type Identity = { subject: string; issuer: string; email: string | null; email_verified: boolean; display_name: string | null };
export type SessionInfo = { identity: Identity; csrf_token: string };

export type WorkspaceChoice = {
  tenant_id: string;
  tenant_name: string;
  workspace_id: string;
  workspace_name: string;
  membership_role: string;
};

export type Workspace = { id: string; name: string; slug: string; status: string; version: number };

export type Member = {
  membership_id: string;
  user_id: string;
  display_name: string | null;
  email: string | null;
  role: string;
  workspace_id: string | null;
  status: string;
  version?: number;
};
export type Invitation = { invitation_id: string; email: string; role: string; workspace_id: string; expires_at: string; created_at: string };
/** accept_token is null when the response is an idempotent replay: the token is shown only once. */
export type InvitationCreated = { invitation_id: string; expires_at: string; accept_token: string | null };
export type AcceptedInvitation = { membership_id: string; tenant_id: string; workspace_id: string; role: string };

export type ProductProfile = {
  website_url: string | null;
  value_proposition: string | null;
  target_audiences: string[];
  tone: string | null;
  languages: string[];
  version?: number;
};
export type Product = {
  id: string;
  tenant_id: string;
  workspace_id: string;
  slug: string;
  name: string;
  description: string | null;
  status: string;
  version: number;
  idempotent_replay?: boolean;
  profile?: ProductProfile | null;
};
export type ProductPage = { items: Product[]; next_cursor: string | null };

export type ModelSpecView = {
  id: string;
  context_tokens: number;
  max_output_tokens: number | null;
  capabilities: string[];
  input_cost_per_mtok_usd: string | number | null;
  output_cost_per_mtok_usd: string | number | null;
};
export type ConnectorType = "ollama" | "openai_compatible" | "anthropic" | "fake";
export type ProviderConfig = {
  id: string;
  connector_type: ConnectorType;
  display_name: string;
  base_url: string | null;
  credential_configured: boolean;
  credential_kind: string;
  preset_key: string | null;
  settings: Record<string, string>;
  billing_mode: string;
  locality: string;
  allowed_classifications: string[];
  models: ModelSpecView[];
  allowance_remaining: string | number | null;
  enabled: boolean;
  version: number;
  last_health_status: string | null;
  last_health_at: string | null;
};
export type ProviderHealth = { provider_id: string; healthy: boolean; detail: string | null; latency_ms: number | null; models_discovered: number };
export type AiPolicy = {
  zero_cost_mode: boolean;
  monthly_spend_cap_usd: string | null;
  month_spend_usd: string;
  allowed_classifications: string[];
  redact_emails?: boolean;
  version: number;
};
export type GenerateResult = {
  request_id: string;
  idempotent_replay: boolean;
  text: string | null;
  connector_type: string | null;
  model: string | null;
  usage: { input_tokens: number; output_tokens: number };
  outcome: "succeeded" | "failed" | "blocked";
  latency_ms: number | null;
  route: unknown;
};

export type EmergencyCapability = "all" | "publishing" | "ai" | "jobs";
export type EmergencyStopEntry = { id: string; tenant_id: string | null; scope: "tenant" | "platform" | string; capability: string; reason: string; engaged_at: string };

export type SourceKind = "url" | "github_repo" | "text" | "file";
export type SourceStatus = "queued" | "ingesting" | "ready" | "failed" | "disabled";
export type KnowledgeSource = {
  id: string;
  kind: SourceKind;
  uri: string | null;
  title: string | null;
  status: SourceStatus;
  error_code: string | null;
  document_count: number;
  chunk_count: number;
  last_ingested_at: string | null;
  version: number;
};
export type KnowledgeHit = { chunk_id: string; source_id: string; source_uri: string | null; title: string | null; text: string; score: number };

export type ContentChannel = "mastodon" | "bluesky" | "blog" | "email" | "generic";
export type ContentFormat = "post" | "thread" | "article" | "newsletter";
export type ContentStatus = "draft" | "in_review" | "approved" | "rejected" | "scheduled" | "published" | "archived";
export type QaStatus = "pending" | "pass" | "warn" | "fail";
export type ContentSummary = {
  id: string;
  product_id: string;
  channel: ContentChannel;
  format: ContentFormat;
  status: ContentStatus;
  title: string | null;
  excerpt: string | null;
  qa_status: QaStatus;
  updated_at: string;
  version: number;
};
export type ContentPage = { items: ContentSummary[]; next_cursor: string | null };
export type ContentClaim = { id: string; text: string; status: "supported" | "unsupported" | "needs_review"; evidence: { chunk_id: string; source_uri: string | null; quote: string }[] };
export type ContentDetail = {
  id: string;
  product_id: string;
  channel: ContentChannel;
  format: ContentFormat;
  status: ContentStatus;
  title: string | null;
  qa_status: QaStatus;
  version: number;
  body: string;
  items: string[];
  versions: { id: string; number: number; body: string; author_type: "agent" | "user"; created_at: string }[];
  claims: ContentClaim[];
  qa: { status: QaStatus; checks: { key: string; status: QaStatus; message: string }[] };
  approvals: { decision: string; actor_display: string | null; note: string | null; created_at: string }[];
};
export type AgentRun = { id: string; agent_key: string; status: "queued" | "running" | "succeeded" | "failed" | "blocked" | "cancelled"; error_code: string | null; asset_ids: string[]; started_at: string | null; finished_at: string | null };

export type ChannelProvider = { key: string; auth: "oauth" | "app_password" };
export type ChannelConnection = { id: string; provider: string; display_name: string | null; account_handle: string | null; status: "active" | "needs_reauth" | "disabled"; created_at: string; version: number; last_synced_at?: string | null; sync_error?: string | null };

export type EngagementKind = "mention" | "reply" | "quote" | "like" | "repost" | "follow";
export type EngagementStatus = "new" | "handled" | "archived";
/** Third-party text: display as plain text only. */
export type Engagement = {
  id: string;
  channel_id: string;
  provider: string;
  channel_handle: string | null;
  publication_id: string | null;
  kind: EngagementKind;
  author_handle: string;
  author_display_name: string;
  author_url: string | null;
  text: string;
  url: string | null;
  created_at_remote: string;
  fetched_at: string;
  status: EngagementStatus;
  handled_at: string | null;
  reply_content_id: string | null;
  version: number;
};
export type ReplyDraft = { content_id: string; created: boolean; engagement: Engagement };
export type SocialSummary = { engagement_new: number; posts_7d: number; scheduled: number; failed_7d: number };

export type PublicationStatus = "scheduled" | "publishing" | "published" | "failed" | "cancelled" | "blocked";
export type Publication = {
  id: string;
  content_id: string;
  channel_id: string;
  scheduled_at: string | null;
  status: PublicationStatus;
  external_url: string | null;
  error_code: string | null;
  published_at: string | null;
  metrics: { likes: number; reposts: number; replies: number; collected_at: string } | null;
  is_reply?: boolean;
};

export type GrowthMetric = {
  key: string;
  label: string;
  group: "acquisition" | "funnel" | "revenue" | "activity" | "ai";
  status: "ok" | "not_tracked" | "unavailable";
  value: number | null;
  unit: "count" | "usd";
  source: string;
  basis: "period" | "snapshot";
  period_from: string | null;
  period_to: string | null;
  scope: "product" | "workspace";
  note: string | null;
  how_to: string | null;
  certain: boolean | null;
};
export type GrowthRate = {
  key: string;
  label: string;
  numerator_key: string;
  denominator_key: string;
  status: "ok" | "unavailable";
  value: number | null;
  reason: "denominator_zero" | "source_not_tracked" | null;
  note: string;
};
export type GrowthChannel = { channel: string; published: number; observed: number; engagement_total: number | null; engagement_per_post: number | null };
export type GrowthSummary = {
  product_id: string | null;
  period_from: string;
  period_to: string;
  generated_at: string;
  metrics: GrowthMetric[];
  rates: GrowthRate[];
  channels: GrowthChannel[];
  notes: string[];
};

export type ExperimentStatus = "draft" | "running" | "ready_to_conclude" | "stopped" | "concluded";
export type ExperimentMetric = "link_clicks" | "landing_conversion_rate" | "email_click_rate" | "email_open_rate";
export type ExperimentArtifactKind = "tracked_link" | "publication" | "content_asset" | "email_campaign";
export type ExperimentDecision = "adopt_winner" | "keep_control" | "inconclusive";
export type ExperimentVariant = {
  id: string;
  name: string;
  is_control: boolean;
  artifact_kind: ExperimentArtifactKind;
  artifact_id: string;
  artifact_label: string | null;
  position: number;
};
export type Experiment = {
  id: string;
  tenant_id: string;
  workspace_id: string;
  product_id: string | null;
  name: string;
  hypothesis: string;
  metric: ExperimentMetric;
  goal_name: string | null;
  alpha: number;
  min_sample: number;
  stop_rule: "end_date" | "min_sample";
  starts_at: string;
  ends_at: string;
  status: ExperimentStatus;
  origin: "human" | "agent";
  started_at: string | null;
  ready_at: string | null;
  ready_reason: string | null;
  stopped_at: string | null;
  concluded_at: string | null;
  conclusion_decision: ExperimentDecision | null;
  conclusion_variant_id: string | null;
  conclusion_note: string | null;
  concluded_by: string | null;
  version: number;
  created_by: string;
  created_at: string;
  updated_at: string;
  variants: ExperimentVariant[];
};
export type ExperimentMetricInfo = {
  key: ExperimentMetric;
  label: string;
  kind: "proportion" | "count";
  artifact_kinds: ExperimentArtifactKind[];
  requires_goal: boolean;
  description: string;
  caveats: string[];
};
export type ExperimentVerdict = "in_progress" | "stopped_early" | "insufficient_data" | "winner" | "control_better" | "no_significant_difference";
export type ExperimentArm = { variant_id: string; name: string; is_control: boolean; count: number; trials: number | null; rate: number | null; sample: number; sample_ok: boolean; available: boolean; note: string | null };
export type ExperimentComparison = {
  variant_id: string;
  effect_kind: "rate_ratio" | "rate_difference";
  estimate: number | null;
  ci_low: number | null;
  ci_high: number | null;
  z: number | null;
  p_value: number | null;
  status: "insufficient_data" | "not_significant" | "significantly_better" | "significantly_worse";
  reason: string | null;
};
export type ExperimentResult = {
  metric: ExperimentMetric;
  method: string;
  alpha: number;
  adjusted_alpha: number;
  confidence_level: number;
  min_sample: number;
  stop_rule: "end_date" | "min_sample";
  stop_condition: { met: boolean; reason: string | null };
  arms: ExperimentArm[];
  comparisons: ExperimentComparison[];
  verdict: ExperimentVerdict;
  winner_variant_id: string | null;
  summary: string;
  assumptions: string[];
  window_start: string | null;
  window_end: string | null;
  computed_at: string;
};
export type ExperimentResults = { experiment_id: string; status: ExperimentStatus; frozen: boolean; result: ExperimentResult | null };
export type ExperimentVariantInput = { name: string; is_control: boolean; artifact_kind: ExperimentArtifactKind; artifact_id: string };
export type ExperimentInput = {
  name: string;
  hypothesis: string;
  product_id: string | null;
  metric: ExperimentMetric;
  goal_name: string | null;
  alpha: number;
  min_sample: number;
  stop_rule: "end_date" | "min_sample";
  starts_at: string;
  ends_at: string;
  variants: ExperimentVariantInput[];
};
