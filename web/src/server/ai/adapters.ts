import type { ProviderKind } from "@/db/schema";

export type ChatRequest = {
  model: string;
  system: string;
  prompt: string;
  /** JSON schema for structured output (optional). */
  jsonSchema?: Record<string, unknown>;
  maxTokens: number;
  temperature?: number;
};

export type ChatResult = {
  text: string;
  inputTokens: number;
  outputTokens: number;
};

export type ProviderConfig = {
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string | null;
  timeoutMs: number;
};

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

const DEFAULT_BASE: Record<ProviderKind, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  ollama: "http://localhost:11434",
  openai_compatible: "",
};

export function baseUrlFor(cfg: Pick<ProviderConfig, "kind" | "baseUrl">): string {
  const url = (cfg.baseUrl || DEFAULT_BASE[cfg.kind]).replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(url)) throw new ProviderError("The provider address must start with http:// or https://", null, false);
  return url;
}

async function http(cfg: ProviderConfig, url: string, init: RequestInit, signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(cfg.timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: combined, redirect: "error" });
  } catch (err) {
    const e = err as Error;
    const timedOut = e.name === "TimeoutError" || timeout.aborted;
    throw new ProviderError(timedOut ? `No answer within ${cfg.timeoutMs / 1000}s` : `Could not reach the provider: ${e.message}`, null, true);
  }
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 300);
    try {
      const j = JSON.parse(text);
      detail = j?.error?.message ?? j?.error ?? j?.message ?? detail;
    } catch {}
    const retryable = res.status === 429 || res.status >= 500;
    throw new ProviderError(`Provider answered ${res.status}: ${String(detail).slice(0, 300)}`, res.status, retryable);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderError("The provider returned something that is not JSON", res.status, true);
  }
}

function bearer(cfg: ProviderConfig): Record<string, string> {
  return cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {};
}

/* ---------------- OpenAI (Responses API) ---------------- */

async function openaiChat(cfg: ProviderConfig, req: ChatRequest, signal?: AbortSignal): Promise<ChatResult> {
  const body: Record<string, unknown> = {
    model: req.model,
    instructions: req.system,
    input: req.prompt,
    max_output_tokens: req.maxTokens,
  };
  if (req.temperature != null) body.temperature = req.temperature;
  if (req.jsonSchema) body.text = { format: { type: "json_schema", name: "result", schema: req.jsonSchema, strict: false } };
  const data = (await http(
    cfg,
    `${baseUrlFor(cfg)}/responses`,
    { method: "POST", headers: { "Content-Type": "application/json", ...bearer(cfg) }, body: JSON.stringify(body) },
    signal,
  )) as {
    output?: { type: string; content?: { type: string; text?: string }[] }[];
    usage?: { input_tokens?: number; output_tokens?: number };
  };
  const text = (data.output ?? [])
    .filter((o) => o.type === "message")
    .flatMap((o) => o.content ?? [])
    .filter((c) => c.type === "output_text")
    .map((c) => c.text ?? "")
    .join("");
  return { text, inputTokens: data.usage?.input_tokens ?? 0, outputTokens: data.usage?.output_tokens ?? 0 };
}

/* ---------------- OpenAI-compatible (Chat Completions) ---------------- */

async function compatibleChat(cfg: ProviderConfig, req: ChatRequest, signal?: AbortSignal): Promise<ChatResult> {
  const system = req.jsonSchema
    ? `${req.system}\n\nReply with JSON only, matching this JSON schema:\n${JSON.stringify(req.jsonSchema)}`
    : req.system;
  const body: Record<string, unknown> = {
    model: req.model,
    max_tokens: req.maxTokens,
    messages: [
      { role: "system", content: system },
      { role: "user", content: req.prompt },
    ],
  };
  if (req.jsonSchema) body.response_format = { type: "json_object" };
  if (req.temperature != null) body.temperature = req.temperature;
  const data = (await http(
    cfg,
    `${baseUrlFor(cfg)}/chat/completions`,
    { method: "POST", headers: { "Content-Type": "application/json", ...bearer(cfg) }, body: JSON.stringify(body) },
    signal,
  )) as { choices?: { message?: { content?: string } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } };
  return {
    text: data.choices?.[0]?.message?.content ?? "",
    inputTokens: data.usage?.prompt_tokens ?? 0,
    outputTokens: data.usage?.completion_tokens ?? 0,
  };
}

/* ---------------- Anthropic (Messages API) ---------------- */

function anthropicHeaders(cfg: ProviderConfig): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
    ...(cfg.apiKey ? { "x-api-key": cfg.apiKey } : {}),
  };
}

async function anthropicChat(cfg: ProviderConfig, req: ChatRequest, signal?: AbortSignal): Promise<ChatResult> {
  const body: Record<string, unknown> = {
    model: req.model,
    max_tokens: req.maxTokens,
    system: req.system,
    messages: [{ role: "user", content: req.prompt }],
  };
  if (req.temperature != null) body.temperature = req.temperature;
  if (req.jsonSchema) {
    // Forcing a single tool call is the long-standing way to get schema-shaped output.
    body.tools = [{ name: "submit_result", description: "Submit the result.", input_schema: req.jsonSchema }];
    body.tool_choice = { type: "tool", name: "submit_result" };
  }
  const data = (await http(
    cfg,
    `${baseUrlFor(cfg)}/messages`,
    { method: "POST", headers: anthropicHeaders(cfg), body: JSON.stringify(body) },
    signal,
  )) as {
    content?: { type: string; text?: string; input?: unknown }[];
    usage?: { input_tokens?: number; output_tokens?: number };
  };
  const blocks = data.content ?? [];
  const tool = blocks.find((b) => b.type === "tool_use");
  const text = tool ? JSON.stringify(tool.input) : blocks.filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
  return { text, inputTokens: data.usage?.input_tokens ?? 0, outputTokens: data.usage?.output_tokens ?? 0 };
}

/* ---------------- Ollama ---------------- */

async function ollamaChat(cfg: ProviderConfig, req: ChatRequest, signal?: AbortSignal): Promise<ChatResult> {
  const body: Record<string, unknown> = {
    model: req.model,
    stream: false,
    messages: [
      { role: "system", content: req.system },
      { role: "user", content: req.prompt },
    ],
    options: { num_predict: req.maxTokens, ...(req.temperature != null ? { temperature: req.temperature } : {}) },
  };
  if (req.jsonSchema) body.format = req.jsonSchema;
  const data = (await http(
    cfg,
    `${baseUrlFor(cfg)}/api/chat`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
    signal,
  )) as { message?: { content?: string }; prompt_eval_count?: number; eval_count?: number };
  return { text: data.message?.content ?? "", inputTokens: data.prompt_eval_count ?? 0, outputTokens: data.eval_count ?? 0 };
}

export async function chat(cfg: ProviderConfig, req: ChatRequest, signal?: AbortSignal): Promise<ChatResult> {
  switch (cfg.kind) {
    case "openai":
      return openaiChat(cfg, req, signal);
    case "anthropic":
      return anthropicChat(cfg, req, signal);
    case "ollama":
      return ollamaChat(cfg, req, signal);
    case "openai_compatible":
      return compatibleChat(cfg, req, signal);
  }
}

/** Lists model ids the credential can use. Also serves as the connectivity check. */
export async function listModels(cfg: ProviderConfig): Promise<string[]> {
  const base = baseUrlFor(cfg);
  switch (cfg.kind) {
    case "openai":
    case "openai_compatible": {
      const data = (await http(cfg, `${base}/models`, { headers: bearer(cfg) })) as { data?: { id: string }[] };
      return (data.data ?? []).map((m) => m.id).sort();
    }
    case "anthropic": {
      const data = (await http(cfg, `${base}/models?limit=100`, { headers: anthropicHeaders(cfg) })) as { data?: { id: string }[] };
      return (data.data ?? []).map((m) => m.id);
    }
    case "ollama": {
      const data = (await http(cfg, `${base}/api/tags`, {})) as { models?: { name: string }[] };
      return (data.models ?? []).map((m) => m.name).sort();
    }
  }
}
