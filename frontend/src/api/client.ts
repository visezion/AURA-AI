const BASE = "/api/v1";

export class ApiError extends Error {
  status: number;
  code: string;
  retryAfter: number | null;
  /** Optional server message (gateway errors) or flattened 422 validation problems. */
  detail: string | null;
  constructor(status: number, code: string, retryAfter: number | null = null, detail: string | null = null) {
    super(code);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
    this.detail = detail;
  }
}

const FRIENDLY: Record<string, string> = {
  access_denied: "You do not have permission to do that here.",
  csrf_denied: "Your session security token expired. Reload the page and try again.",
  origin_denied: "This request came from an unexpected origin and was blocked.",
  session_required: "Please sign in to continue.",
  registration_disabled: "Self-service organization registration is disabled on this deployment.",
  version_conflict: "Someone else changed this record. Reload to see the latest version, then retry.",
  last_owner: "An organization must keep at least one owner.",
  idempotency_conflict: "That request was already used with different content. Reopen the form and try again.",
  slug_conflict: "That slug is already in use.",
  product_conflict: "A product with that slug already exists in this workspace.",
  emergency_stop_active: "An emergency stop is active for this capability.",
  qa_failed: "Quality checks failed. Fix the flagged issues in the draft before continuing.",
  self_approval_disabled: "You cannot approve content you submitted. Ask another reviewer.",
  policy_blocked: "A workspace policy blocked this action.",
  billing_disabled: "Billing is not enabled on this deployment.",
  admin_disabled: "Platform administration is not enabled on this deployment.",
  self_approval_denied: "You cannot approve content you wrote yourself. Ask another reviewer, or allow self-approval in content settings.",
  qa_pending: "Quality checks have not finished yet. Try again in a moment.",
  qa_not_submittable: "Quality checks must pass before this can be submitted.",
  invalid_body: "The text is empty or too long.",
  invalid_channel_format: "That format is not available for the chosen channel.",
  product_not_found: "That product could not be found or is not active.",
  content_not_found: "That content could not be found.",
  product_archived: "This product is archived. Restore it before editing.",
  http_422: "Some values were rejected as invalid. Check the fields and try again.",
  source_conflict: "That source has already been added to this product.",
  source_disabled: "This source is disabled and cannot be refreshed.",
  source_not_found: "That knowledge source could not be found.",
  uri_required: "A URL is required for this source type.",
  text_required: "Pasted text is required for this source type.",
  text_too_large: "That text is too large to index.",
  invalid_url: "Enter a valid public http(s) URL.",
  ssrf_blocked: "That address is not a public website and cannot be fetched.",
  invalid_github_repo: "Enter a public GitHub repository URL such as https://github.com/owner/repo.",
  github_not_found: "That GitHub repository could not be found or is not public.",
  no_changes: "There was nothing to change.",
  invalid_state: "That action is not available in the current state.",
  no_cadence: "Set a posting cadence for at least one selected channel before activating.",
  campaign_ended: "This campaign's end date has already passed.",
  slot_conflict: "Another slot already uses that channel and time.",
  planned_at_in_past: "Choose a time in the future.",
  planned_at_outside_campaign: "Choose a time within the campaign dates.",
  invalid_allowed_channels: "Allowed channels must be channels of this campaign.",
  competitor_exists: "A competitor with that website already exists for this product.",
  consent_required: "This contact has no granted consent, so a lead cannot be created.",
  sender_not_configured: "Complete the sender identity and SMTP settings first (Settings, Email).",
  email_not_configured: "Complete the sender identity and SMTP settings first (Settings, Email).",
  attestation_required: "You must attest that you have permission to email these contacts.",
  csv_email_column_required: "The CSV needs a header row with an email column.",
  csv_too_many_rows: "The CSV has more rows than this deployment allows.",
  campaign_not_schedulable: "This email campaign cannot be scheduled in its current state.",
  campaign_not_cancellable: "This email campaign can no longer be cancelled.",
  campaign_not_editable: "Only draft email campaigns can be edited.",
  subscription_inactive: "Your subscription is not active, so this change was refused.",
  list_not_found: "That email list no longer exists. Reload and choose another.",
  contact_not_found: "That contact no longer exists.",
  owner_not_member: "The chosen owner is not an active member of this workspace.",
  body_or_content_required: "Provide either a plain-text body or an approved newsletter, not both.",
  consent_version_immutable: "A consent version cannot be edited once it exists. Add a new version name instead.",
  consent_version_unknown: "The current consent version must be one of the form's versions.",
  invalid_origin: "Allowed origins must be https origins such as https://www.example.com.",
  invalid_smtp_host: "The SMTP host is not valid.",
  smtp_host_not_allowed: "That SMTP host is not allowed on this deployment.",
  smtp_tls_required: "An encrypted SMTP connection (STARTTLS or SSL) is required on this deployment.",
  invalid_email: "That email address is not valid.",
  scheduled_at_timezone_required: "The send time must include a time zone.",
  scheduled_at_too_far: "Choose a time within the next year.",
  content_not_publishable: "That content is not approved for publishing.",
  channel_not_active: "That channel is not active. Reconnect it in Settings, Channels.",
  channel_not_found: "That channel no longer exists.",
  publication_not_cancellable: "This publication can no longer be cancelled. Reload to see its current state.",
  secret_store_unavailable: "The secret store is unavailable, so the credentials could not be saved. Try again shortly.",
  instance_registration_failed: "The Mastodon instance refused the connection request.",
  invalid_range: "The start date must not be after the end date.",
  range_too_large: "Choose a shorter date range.",
  site_not_found: "That website no longer exists.",
  link_not_found: "That tracked link no longer exists.",
  emergency_stop: "An emergency stop is active for this capability.",
  invitation_invalid: "This invitation is invalid, expired or already used.",
  invitation_exists: "A pending invitation for that email already exists in this workspace.",
  already_member: "This account already belongs to that organization.",
  slug_taken: "That organization slug is already in use.",
  workspace_slug_conflict: "A workspace with that slug already exists.",
  workspace_archived: "This workspace is archived. Restore it to make changes.",
  workspace_not_found: "That workspace could not be found or is not active.",
  tenant_not_found: "That organization could not be found.",
  identity_email_required: "Your sign-in account has no verified email address, so it cannot join an organization.",
  identity_conflict: "This sign-in identity conflicts with an existing account.",
  default_plan_unavailable: "No default plan is configured, so an organization cannot be created right now.",
  provider_name_conflict: "An AI provider with that name already exists.",
  provider_not_found: "That AI provider no longer exists.",
  request_in_progress: "That request is still being processed. Wait a moment and try again.",
  invalid_idempotency_key: "The request could not be submitted safely. Reload the page and try again.",
  quota_exceeded: "Your plan limit has been reached for this resource. Upgrade your plan or free up capacity, then try again.",
  reservation_unavailable: "Capacity for this action is temporarily unavailable. Try again shortly.",
  entitlement_disabled: "Your plan does not include this feature. Upgrade your plan to use it.",
  quota: "The AI usage allowance has been reached, so the request was refused.",
  unavailable: "No AI provider is available for this request. Check provider settings and health.",
  unsupported_capability: "No configured AI provider supports this request.",
  rate_limited: "The service is rate limited. Try again shortly.",
  transient: "A temporary provider error occurred. Try again shortly.",
  auth: "The AI provider rejected its credentials. Check the provider credential reference.",
  billing_not_configured: "Billing is not fully configured on this deployment. Contact your operator.",
  billing_customer_unavailable: "The billing account could not be prepared. Try again shortly.",
  billing_email_required: "A verified email address is required to start checkout.",
  plan_not_purchasable: "That plan cannot be purchased online.",
  no_billing_customer: "Manage billing becomes available after your first checkout.",
  invalid_announcement_window: "The end time must be after the start time.",
  sync_rate_limited: "The inbox was just refreshed. Give it a moment before refreshing again.",
  engagement_not_replyable: "Only mentions and replies can be answered.",
  engagement_not_found: "That message is no longer in the inbox.",
  session_expired: "Your session expired. Please sign in again.",
  payload_too_large: "That request is too large.",
  validation_error: "Some fields are invalid.",
  network_error: "Cannot reach the AURA API. Check your connection and try again.",
};

export function errorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return "Something went wrong. Please try again.";
  if (error.status === 429 || (error.status === 503 && error.retryAfter)) {
    return error.retryAfter ? `Too many requests. Try again in ${error.retryAfter} seconds.` : "Too many requests. Please wait a moment and try again.";
  }
  if (error.code === "policy_blocked" && error.detail === "emergency_stop") return FRIENDLY.emergency_stop;
  if (error.status === 422 && error.detail && (error.code === "validation_error" || !FRIENDLY[error.code])) return `Please check your input: ${error.detail}`;
  if (error.code.startsWith("entitlement_") && error.code !== "entitlement_disabled") {
    return "Your plan limit has been reached for this resource. Upgrade your plan or free up capacity, then try again.";
  }
  if (FRIENDLY[error.code]) return FRIENDLY[error.code];
  if (error.status === 401) return FRIENDLY.session_required;
  if (error.status === 402) return "A payment is required for this action. Check billing settings.";
  if (error.status === 404) return "That record could not be found.";
  if (error.status === 409) return "This conflicts with existing data.";
  if (error.status === 403) return "You do not have permission to do that here.";
  if (error.status >= 500) return "The server hit an error. Please try again shortly.";
  return `Request failed (${error.code}).`;
}

let csrfToken = "";
let onUnauthorized: (() => void) | null = null;

export function setCsrfToken(token: string) {
  csrfToken = token;
}
export function setUnauthorizedHandler(handler: (() => void) | null) {
  onUnauthorized = handler;
}

export type RequestOptions = {
  body?: unknown;
  idempotencyKey?: string;
  signal?: AbortSignal;
  query?: Record<string, string | number | undefined | null>;
};

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Mutations are retried once after a csrf_denied 403 with a freshly fetched token and the same Idempotency-Key. */
export async function api<T>(method: Method, path: string, options: RequestOptions = {}): Promise<T> {
  if (method === "GET") return request<T>(method, path, options);
  const key = options.idempotencyKey ?? crypto.randomUUID();
  try {
    return await request<T>(method, path, { ...options, idempotencyKey: key });
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 403 || error.code !== "csrf_denied") throw error;
    const session = await request<{ csrf_token: string }>("GET", "/browser-session/me", { signal: options.signal });
    setCsrfToken(session.csrf_token);
    return request<T>(method, path, { ...options, idempotencyKey: key });
  }
}

/** Bare-list endpoints return the next page's cursor in the X-Next-Cursor header. */
export type ListPage<T> = { items: T[]; next_cursor: string | null };
type ResponseMeta = { nextCursor: string | null };
export async function apiList<T>(path: string, options: RequestOptions = {}): Promise<ListPage<T>> {
  const meta: ResponseMeta = { nextCursor: null };
  const items = await request<T[]>("GET", path, options, meta);
  return { items, next_cursor: meta.nextCursor };
}

async function request<T>(method: Method, path: string, options: RequestOptions, meta?: ResponseMeta): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (method !== "GET") {
    headers["X-CSRF-Token"] = csrfToken;
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
  }
  if (method !== "GET") headers["Idempotency-Key"] = options.idempotencyKey ?? crypto.randomUUID();
  let url = `${BASE}${path}`;
  if (options.query) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(options.query)) {
      if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
    }
    const qs = params.toString();
    if (qs) url += `?${qs}`;
  }
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      credentials: "same-origin",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    });
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === "AbortError") throw cause;
    throw new ApiError(0, "network_error");
  }
  if (meta) meta.nextCursor = response.headers.get("X-Next-Cursor");
  if (response.status === 204) return undefined as T;
  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const detail = (data as { detail?: unknown } | null)?.detail;
    let code: string;
    let message: string | null = null;
    if (Array.isArray(detail)) {
      // FastAPI request validation: a list of { loc, msg, type } problems.
      code = "validation_error";
      message = detail
        .slice(0, 3)
        .map((d) => {
          const item = d as { loc?: unknown; msg?: unknown };
          const where = Array.isArray(item.loc) ? item.loc.filter((x) => x !== "body" && x !== "query").join(".") : "";
          return `${where ? `${where}: ` : ""}${typeof item.msg === "string" ? item.msg : "invalid value"}`;
        })
        .join("; ");
    } else if (typeof detail === "object" && detail !== null && "code" in detail) {
      code = String((detail as { code: unknown }).code);
      const m = (detail as { message?: unknown }).message;
      if (typeof m === "string") message = m;
    } else {
      code = typeof detail === "string" ? detail : `http_${response.status}`;
    }
    const retry = Number(response.headers.get("Retry-After"));
    if (response.status === 401 && onUnauthorized) onUnauthorized();
    throw new ApiError(response.status, code, Number.isFinite(retry) && retry > 0 ? retry : null, message);
  }
  return data as T;
}

export const tenantPath = (tenantId: string, rest = "") => `/tenants/${encodeURIComponent(tenantId)}${rest}`;
export const workspacePath = (tenantId: string, workspaceId: string, rest = "") =>
  tenantPath(tenantId, `/workspaces/${encodeURIComponent(workspaceId)}${rest}`);
