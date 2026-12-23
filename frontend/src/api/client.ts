const BASE = "/api/v1";

export class ApiError extends Error {
  status: number;
  code: string;
  retryAfter: number | null;
  constructor(status: number, code: string, retryAfter: number | null = null) {
    super(code);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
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
  network_error: "Cannot reach the AURA API. Check your connection and try again.",
};

export function errorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return "Something went wrong. Please try again.";
  if (error.status === 429) {
    return error.retryAfter ? `Too many requests. Try again in ${error.retryAfter} seconds.` : "Too many requests. Please wait a moment and try again.";
  }
  if (error.code.startsWith("entitlement_")) {
    return "Your plan limit has been reached for this resource. Upgrade your plan or free up capacity, then try again.";
  }
  if (FRIENDLY[error.code]) return FRIENDLY[error.code];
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

export async function api<T>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, options: RequestOptions = {}): Promise<T> {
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
  if (response.status === 204) return undefined as T;
  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const detail = (data as { detail?: unknown } | null)?.detail;
    const code =
      typeof detail === "object" && detail !== null && "code" in detail
        ? String((detail as { code: unknown }).code)
        : typeof detail === "string"
          ? detail
          : `http_${response.status}`;
    const retry = Number(response.headers.get("Retry-After"));
    if (response.status === 401 && onUnauthorized) onUnauthorized();
    throw new ApiError(response.status, code, Number.isFinite(retry) && retry > 0 ? retry : null);
  }
  return data as T;
}

export const tenantPath = (tenantId: string, rest = "") => `/tenants/${encodeURIComponent(tenantId)}${rest}`;
export const workspacePath = (tenantId: string, workspaceId: string, rest = "") =>
  tenantPath(tenantId, `/workspaces/${encodeURIComponent(workspaceId)}${rest}`);
