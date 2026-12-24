export const RESEARCH_USER_AGENT = "AuraBot/1.0 (+https://github.com/; marketing research)";

export class ResearchHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Seconds until a retry is sensible (from Retry-After), when the server said. */
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "ResearchHttpError";
  }
}

export type ResearchFetchOptions = {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  method?: "GET" | "POST";
  /** Sent as is; pass a string (JSON or form-encoded) and set Content-Type in headers. Objects are sent as JSON. */
  body?: string | Record<string, unknown>;
};

/** Host + path only: query strings can carry keys or search terms, so they never go into errors. */
function describe(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}`;
  } catch {
    return "request";
  }
}

/**
 * JSON request to a fixed, official API host. Identifies as AuraBot, times out, never sleeps on rate
 * limits: a 429 throws an error that says when to retry. Credentials come only from the caller's headers
 * and are never echoed in errors.
 */
export async function researchFetchJson<T>(url: string, opts: ResearchFetchOptions = {}): Promise<T> {
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? 12_000);
  const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
  const isJsonBody = opts.body !== undefined && typeof opts.body !== "string";
  let res: Response;
  try {
    res = await fetch(url, {
      method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
      signal,
      headers: {
        "User-Agent": RESEARCH_USER_AGENT,
        Accept: "application/json",
        ...(isJsonBody ? { "Content-Type": "application/json" } : {}),
        ...opts.headers,
      },
      body: opts.body === undefined ? undefined : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body),
    });
  } catch (e) {
    if (opts.signal?.aborted) throw new Error("Cancelled.");
    if (timeout.aborted) throw new Error(`${describe(url)} timed out.`);
    throw new Error(`${describe(url)} could not be reached: ${e instanceof Error ? e.message : "network error"}.`);
  }
  if (res.status === 429 || res.status === 403 || res.status === 503) {
    const ra = res.headers.get("retry-after");
    const reset = res.headers.get("x-ratelimit-reset");
    let secs: number | undefined;
    if (ra && /^\d+$/.test(ra.trim())) secs = Number(ra);
    else if (ra && !Number.isNaN(Date.parse(ra))) secs = Math.max(0, Math.ceil((Date.parse(ra) - Date.now()) / 1000));
    else if (res.status !== 503 && reset && /^\d+$/.test(reset) && res.headers.get("x-ratelimit-remaining") === "0") {
      secs = Math.max(0, Number(reset) - Math.floor(Date.now() / 1000));
    }
    if (res.status === 429 || secs !== undefined) {
      await res.body?.cancel();
      throw new ResearchHttpError(
        `${describe(url)} is rate limited (HTTP ${res.status}). ${secs !== undefined ? `Retry in about ${secs} seconds.` : "Retry later."}`,
        res.status,
        secs,
      );
    }
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new ResearchHttpError(`${describe(url)} returned HTTP ${res.status}.`, res.status);
  }
  try {
    return (await res.json()) as T;
  } catch {
    throw new ResearchHttpError(`${describe(url)} returned a response that is not valid JSON.`, res.status);
  }
}
