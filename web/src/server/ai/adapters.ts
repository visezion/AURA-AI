import type { ProviderKind } from "@/db/schema";

export type ChatRequest = {
  model: string;
  system: string;
  prompt: string;
  /** JSON schema for structured output (optional). */
  jsonSchema?: Record<string, unknown>;
  maxTokens: number;
  temperature?: number;
  /** Pictures shown with the prompt (vision): small JPEG or PNG, base64 without the data: prefix. */
  images?: ChatImage[];
};

export type ChatImage = { mime: "image/jpeg" | "image/png"; data: string };

export type ChatResult = {
  text: string;
  inputTokens: number;
  outputTokens: number;
  /** True when the model stopped because it hit the output-token limit (the text is incomplete). */
  truncated?: boolean;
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
    input: req.images?.length
      ? [{ role: "user", content: [...req.images.map((i) => ({ type: "input_image", image_url: `data:${i.mime};base64,${i.data}` })), { type: "input_text", text: req.prompt }] }]
      : req.prompt,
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
    status?: string;
    incomplete_details?: { reason?: string } | null;
  };
  const text = (data.output ?? [])
    .filter((o) => o.type === "message")
    .flatMap((o) => o.content ?? [])
    .filter((c) => c.type === "output_text")
    .map((c) => c.text ?? "")
    .join("");
  return {
    text,
    inputTokens: data.usage?.input_tokens ?? 0,
    outputTokens: data.usage?.output_tokens ?? 0,
    truncated: data.status === "incomplete" && data.incomplete_details?.reason === "max_output_tokens",
  };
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
      { role: "user", content: req.images?.length ? [...req.images.map((i) => ({ type: "image_url", image_url: { url: `data:${i.mime};base64,${i.data}` } })), { type: "text", text: req.prompt }] : req.prompt },
    ],
  };
  if (req.jsonSchema) body.response_format = { type: "json_object" };
  if (req.temperature != null) body.temperature = req.temperature;
  const data = (await http(
    cfg,
    `${baseUrlFor(cfg)}/chat/completions`,
    { method: "POST", headers: { "Content-Type": "application/json", ...bearer(cfg) }, body: JSON.stringify(body) },
    signal,
  )) as { choices?: { message?: { content?: string }; finish_reason?: string }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } };
  return {
    text: data.choices?.[0]?.message?.content ?? "",
    inputTokens: data.usage?.prompt_tokens ?? 0,
    outputTokens: data.usage?.completion_tokens ?? 0,
    truncated: data.choices?.[0]?.finish_reason === "length",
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
    messages: [
      {
        role: "user",
        content: req.images?.length ? [...req.images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mime, data: i.data } })), { type: "text", text: req.prompt }] : req.prompt,
      },
    ],
  };
  // No temperature: current Claude models reject it ("`temperature` is deprecated for this model").
  if (req.jsonSchema) {
    // Forcing a single tool call is the long-standing way to get schema-shaped output.
    body.tools = [{ name: "submit_result", description: "Submit the result.", input_schema: req.jsonSchema }];
    body.tool_choice = { type: "tool", name: "submit_result" };
  }
  type MessagesResponse = {
    content?: { type: string; text?: string; input?: unknown }[];
    usage?: { input_tokens?: number; output_tokens?: number };
    stop_reason?: string;
  };
  const send = (b: Record<string, unknown>) =>
    http(cfg, `${baseUrlFor(cfg)}/messages`, { method: "POST", headers: anthropicHeaders(cfg), body: JSON.stringify(b) }, signal) as Promise<MessagesResponse>;
  let data: MessagesResponse;
  try {
    data = await send(body);
  } catch (err) {
    // Newer Claude models refuse forced tool use: let the model choose, and ask for the tool in the prompt.
    if (!(req.jsonSchema && err instanceof ProviderError && err.status === 400 && /tool_choice/i.test(err.message))) throw err;
    data = await send({
      ...body,
      tool_choice: { type: "auto" },
      system: `${req.system}\n\nSubmit your answer by calling the submit_result tool.`,
    });
  }
  const blocks = data.content ?? [];
  const tool = blocks.find((b) => b.type === "tool_use");
  const text = tool ? JSON.stringify(tool.input) : blocks.filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
  return {
    text,
    inputTokens: data.usage?.input_tokens ?? 0,
    outputTokens: data.usage?.output_tokens ?? 0,
    truncated: data.stop_reason === "max_tokens",
  };
}

/* ---------------- Ollama ---------------- */

async function ollamaChat(cfg: ProviderConfig, req: ChatRequest, signal?: AbortSignal): Promise<ChatResult> {
  const body: Record<string, unknown> = {
    model: req.model,
    stream: false,
    messages: [
      { role: "system", content: req.system },
      { role: "user", content: req.prompt, ...(req.images?.length ? { images: req.images.map((i) => i.data) } : {}) },
    ],
    options: { num_predict: req.maxTokens, ...(req.temperature != null ? { temperature: req.temperature } : {}) },
  };
  if (req.jsonSchema) body.format = req.jsonSchema;
  const data = (await http(
    cfg,
    `${baseUrlFor(cfg)}/api/chat`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
    signal,
  )) as { message?: { content?: string }; prompt_eval_count?: number; eval_count?: number; done_reason?: string };
  return {
    text: data.message?.content ?? "",
    inputTokens: data.prompt_eval_count ?? 0,
    outputTokens: data.eval_count ?? 0,
    truncated: data.done_reason === "length",
  };
}

export async function chat(cfg: ProviderConfig, req: ChatRequest, signal?: AbortSignal): Promise<ChatResult> {
  try {
    return await chatOnce(cfg, req, signal);
  } catch (err) {
    // Some models (reasoning models, newer releases) refuse sampling settings: retry once without them.
    if (req.temperature != null && err instanceof ProviderError && err.status === 400 && /temperature/i.test(err.message)) {
      return chatOnce(cfg, { ...req, temperature: undefined }, signal);
    }
    throw err;
  }
}

function chatOnce(cfg: ProviderConfig, req: ChatRequest, signal?: AbortSignal): Promise<ChatResult> {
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
