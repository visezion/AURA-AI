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
export type Invitation = { invitation_id: string; email?: string; role?: string; workspace_id?: string | null; expires_at: string };
export type InvitationCreated = Invitation & { accept_token: string };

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

export type ConnectorType = "ollama" | "openai_compatible" | "anthropic" | "fake";
export type ProviderConfig = {
  id: string;
  connector_type: ConnectorType;
  display_name: string;
  base_url: string | null;
  credential_configured: boolean;
  billing_mode: string;
  locality: string;
  allowed_classifications: string[];
  models: unknown[];
  allowance_remaining: string | number | null;
  enabled: boolean;
  version: number;
  last_health_status: string | null;
  last_health_at: string | null;
};
export type ProviderHealth = { ok?: boolean; status?: string; detail?: string; latency_ms?: number; [k: string]: unknown };
export type AiPolicy = { zero_cost_mode: boolean; allowed_classifications: string[]; redact_emails?: boolean; version: number };
export type GenerateResult = {
  text: string;
  provider: string;
  model: string;
  usage: Record<string, unknown>;
  route_explanation: unknown;
};

export type EmergencyCapability = "all" | "publishing" | "ai" | "jobs";
export type EmergencyStopEntry = { capability: string; reason?: string | null; created_at?: string | null };
