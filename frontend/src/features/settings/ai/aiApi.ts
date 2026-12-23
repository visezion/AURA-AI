import { ApiError, errorMessage } from "../../../api/client";

export type Capability = "text" | "streaming" | "json_output" | "tools" | "embeddings";
export type BillingMode = "local_no_incremental_cost" | "prepaid_allowance" | "pay_as_you_go" | "unknown";

export type ModelSpec = {
  id: string;
  context_tokens: number;
  max_output_tokens: number | null;
  capabilities: Capability[];
  input_cost_per_mtok_usd: string | number | null;
  output_cost_per_mtok_usd: string | number | null;
};

export type PresetModel = {
  id: string;
  display_name: string;
  context_tokens: number;
  max_output_tokens: number | null;
  capabilities: Capability[];
  vision: boolean;
};

export type UrlParam = { key: string; label: string; placeholder: string };

export type CatalogPreset = {
  key: string;
  display_name: string;
  description: string;
  category: "cloud" | "local" | "custom";
  connector_type: string;
  base_url: string;
  base_url_template: string | null;
  url_params: UrlParam[];
  base_url_editable: boolean;
  auth_style: string;
  requires_api_key: boolean;
  key_hint: string;
  billing_mode: BillingMode;
  locality: "local" | "remote";
  billing_configurable: boolean;
  locality_configurable: boolean;
  settings: Record<string, string>;
  models: PresetModel[];
  models_editable: boolean;
  supports_discovery: boolean;
  docs_url: string;
  verified: boolean;
  notes: string;
  available: boolean;
  unavailable_reason: string | null;
};

export type ProviderCatalog = { version: string; presets: CatalogPreset[] };

export type DiscoveredModel = { model: ModelSpec; limits_known: boolean };
export type ProbeResult = { healthy: boolean; latency_ms: number; detail: string; models: DiscoveredModel[]; discovery: string };

export type AgentTarget = { provider_config_id: string; model: string | null };
export type AgentRoute = { agent_key: string; provider_config_id: string; model: string | null; fallbacks: AgentTarget[]; version: number };
export type AgentEntry = {
  agent_key: string;
  display_name: string;
  purpose: string;
  task_class: string;
  required_capabilities: Capability[];
  assignment: AgentRoute | null;
};

export type ProviderCreateInput = {
  connector_type: string;
  display_name: string;
  base_url: string | null;
  api_key: string | null;
  credential_ref: string | null;
  preset_key: string | null;
  settings: Record<string, string>;
  billing_mode: BillingMode;
  locality: "local" | "remote";
  models: ModelSpec[];
  enabled: boolean;
};

export type AiPolicyInput = {
  zero_cost_mode: boolean;
  allowed_classifications: string[];
  redact_emails: boolean;
  expected_version: number;
  monthly_spend_cap_usd: string | null;
  acknowledge_paid_providers: boolean;
  allow_uncapped_spend: boolean;
};

export const BILLING_LABELS: Record<string, string> = {
  local_no_incremental_cost: "Local - no incremental cost",
  prepaid_allowance: "Prepaid allowance (verified balance)",
  pay_as_you_go: "Pay as you go (may incur charges)",
  unknown: "Unknown (blocked in zero-cost mode)",
};

const AI_ERRORS: Record<string, string> = {
  api_key_invalid: "That API key does not look valid. Paste it exactly as the provider shows it, without spaces.",
  api_key_and_credential_ref_conflict: "Provide either an API key or an environment reference, not both.",
  invalid_credential_ref: "That credential reference is not allowed.",
  invalid_provider_settings: "One of the advanced provider settings is not allowed.",
  azure_api_version_required: "Azure OpenAI needs an API version, for example 2024-10-21.",
  unknown_preset: "That provider preset is not recognised.",
  base_url_required: "Enter the provider's base URL.",
  invalid_base_url: "That base URL is not allowed here. Use a public https URL.",
  paid_providers_acknowledgement_required: "Confirm that you understand paid providers may incur charges.",
  spend_cap_or_uncapped_acceptance_required: "Set a monthly spend cap, or explicitly accept uncapped spend.",
  invalid_spend_cap: "The monthly spend cap must be greater than zero.",
  too_many_fallbacks: "At most three fallbacks can be set for one agent.",
  duplicate_assignment_target: "Each provider and model can appear only once in an assignment.",
  model_not_offered_by_provider: "That provider does not list the chosen model. Update its model list first.",
  agent_route_not_found: "That agent already uses automatic routing.",
  credential_not_configured: "This provider has no API key yet.",
  credential_unavailable: "The stored API key could not be read. Rotate the key to fix this.",
  secret_store_unavailable: "The secret store is unavailable, so the key could not be saved. Contact your operator.",
  connector_does_not_use_credentials: "This provider type does not use an API key.",
  no_eligible_route: "No provider is currently allowed to serve this request. Open the route details to see why each candidate was blocked.",
};

/** Error text for AI settings screens: AI-specific codes first, then the shared mapping. */
export function aiErrorMessage(error: unknown): string {
  if (error instanceof ApiError && AI_ERRORS[error.code]) return AI_ERRORS[error.code];
  if (error instanceof ApiError && error.detail && AI_ERRORS[error.detail]) return AI_ERRORS[error.detail];
  return errorMessage(error);
}

export function modelOptionValue(providerId: string, model: string | null): string {
  return `${providerId}|${model ?? ""}`;
}
export function parseModelOption(value: string): AgentTarget | null {
  if (!value) return null;
  const at = value.indexOf("|");
  const provider = value.slice(0, at);
  const model = value.slice(at + 1);
  return { provider_config_id: provider, model: model || null };
}

export function toModelSpec(m: PresetModel): ModelSpec {
  return { id: m.id, context_tokens: m.context_tokens, max_output_tokens: m.max_output_tokens, capabilities: m.capabilities, input_cost_per_mtok_usd: null, output_cost_per_mtok_usd: null };
}

/** Fill {param} placeholders of a base URL template; returns null while a value is missing. */
export function fillUrlTemplate(template: string, values: Record<string, string>): string | null {
  let missing = false;
  const out = template.replace(/\{(\w+)\}/g, (_, key: string) => {
    const v = (values[key] ?? "").trim();
    if (!v) missing = true;
    return encodeURIComponent(v);
  });
  return missing ? null : out;
}
