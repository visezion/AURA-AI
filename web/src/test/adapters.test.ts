import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderError, baseUrlFor, chat, listModels, type ProviderConfig } from "@/server/ai/adapters";

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const stub = (res: Response | (() => Response)) => {
  const f = vi.fn(async () => (typeof res === "function" ? res() : res));
  vi.stubGlobal("fetch", f);
  return f;
};
const lastCall = (f: ReturnType<typeof vi.fn>) => {
  const [url, init] = f.mock.calls.at(-1) as unknown as [string, RequestInit];
  return { url: String(url), init, body: init.body ? JSON.parse(init.body as string) : undefined, headers: init.headers as Record<string, string> };
};
const cfg = (kind: ProviderConfig["kind"], extra: Partial<ProviderConfig> = {}): ProviderConfig => ({ kind, baseUrl: "", apiKey: "key-123", timeoutMs: 5000, ...extra });
const schema = { type: "object", properties: { a: { type: "string" } } };
const req = { model: "m", system: "SYS", prompt: "PROMPT", maxTokens: 100 };

describe("OpenAI", () => {
  it("posts to /responses with instructions, input and json_schema format; parses output_text and usage", async () => {
    const f = stub(
      json({
        output: [
          { type: "reasoning" },
          { type: "message", content: [{ type: "output_text", text: '{"a":' }, { type: "output_text", text: '"b"}' }] },
        ],
        usage: { input_tokens: 11, output_tokens: 4 },
      }),
    );
    const r = await chat(cfg("openai", { baseUrl: "https://api.openai.com/v1/" }), { ...req, jsonSchema: schema, temperature: 0.2 });
    const c = lastCall(f);
    expect(c.url).toBe("https://api.openai.com/v1/responses");
    expect(c.init.method).toBe("POST");
    expect(c.headers.Authorization).toBe("Bearer key-123");
    expect(c.body).toMatchObject({ model: "m", instructions: "SYS", input: "PROMPT", max_output_tokens: 100, temperature: 0.2 });
    expect(c.body.text.format.type).toBe("json_schema");
    expect(c.body.text.format.schema).toEqual(schema);
    expect(r).toMatchObject({ text: '{"a":"b"}', inputTokens: 11, outputTokens: 4 });
  });

  it("omits text.format without a schema and defaults the base URL", async () => {
    const f = stub(json({ output: [{ type: "message", content: [{ type: "output_text", text: "hi" }] }] }));
    const r = await chat(cfg("openai"), req);
    expect(lastCall(f).url).toBe("https://api.openai.com/v1/responses");
    expect(lastCall(f).body.text).toBeUndefined();
    expect(r).toMatchObject({ text: "hi", inputTokens: 0, outputTokens: 0 });
  });
});

describe("Anthropic", () => {
  it("posts to /messages with auth headers and forces a tool call when a schema is given", async () => {
    const f = stub(
      json({
        content: [{ type: "text", text: "ignored" }, { type: "tool_use", name: "submit_result", input: { a: "z" } }],
        usage: { input_tokens: 20, output_tokens: 8 },
      }),
    );
    const r = await chat(cfg("anthropic"), { ...req, jsonSchema: schema });
    const c = lastCall(f);
    expect(c.url).toBe("https://api.anthropic.com/v1/messages");
    expect(c.headers["x-api-key"]).toBe("key-123");
    expect(c.headers["anthropic-version"]).toBeTruthy();
    expect(c.headers.Authorization).toBeUndefined();
    expect(c.body.system).toBe("SYS");
    expect(c.body.messages).toEqual([{ role: "user", content: "PROMPT" }]);
    expect(c.body.tools[0].input_schema).toEqual(schema);
    expect(c.body.tool_choice).toEqual({ type: "tool", name: c.body.tools[0].name });
    expect(JSON.parse(r.text)).toEqual({ a: "z" });
    expect([r.inputTokens, r.outputTokens]).toEqual([20, 8]);
  });

  it("sends no tools without a schema and joins text blocks", async () => {
    const f = stub(json({ content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }));
    const r = await chat(cfg("anthropic"), req);
    expect(lastCall(f).body.tools).toBeUndefined();
    expect(lastCall(f).body.tool_choice).toBeUndefined();
    expect(r.text).toBe("ab");
  });

  it("sends pictures before the prompt for vision, in every provider's format", async () => {
    const images = [{ mime: "image/jpeg" as const, data: "QUJD" }];
    let f = stub(json({ content: [{ type: "text", text: "ok" }] }));
    await chat(cfg("anthropic"), { ...req, images });
    expect(lastCall(f).body.messages[0].content).toEqual([{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "QUJD" } }, { type: "text", text: "PROMPT" }]);
    f = stub(json({ output: [] }));
    await chat(cfg("openai"), { ...req, images });
    expect(lastCall(f).body.input[0].content[0]).toEqual({ type: "input_image", image_url: "data:image/jpeg;base64,QUJD" });
    f = stub(json({ choices: [{ message: { content: "x" } }] }));
    await chat(cfg("openai_compatible", { baseUrl: "http://x/v1" }), { ...req, images });
    expect(lastCall(f).body.messages[1].content[0]).toEqual({ type: "image_url", image_url: { url: "data:image/jpeg;base64,QUJD" } });
    f = stub(json({ message: { content: "x" } }));
    await chat(cfg("ollama"), { ...req, images });
    expect(lastCall(f).body.messages[1].images).toEqual(["QUJD"]);
  });

  it("never sends temperature (current Claude models reject it)", async () => {
    const f = stub(json({ content: [{ type: "text", text: "ok" }] }));
    await chat(cfg("anthropic"), { ...req, temperature: 0.7 });
    expect(lastCall(f).body.temperature).toBeUndefined();
  });
});

describe("truncation and forced-tool fallback", () => {
  it("flags answers cut off at the token limit", async () => {
    stub(json({ content: [{ type: "text", text: "half a sen" }], stop_reason: "max_tokens" }));
    expect((await chat(cfg("anthropic"), req)).truncated).toBe(true);
    stub(json({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] }));
    expect((await chat(cfg("openai"), req)).truncated).toBe(true);
    stub(json({ choices: [{ message: { content: "x" }, finish_reason: "length" }] }));
    expect((await chat(cfg("openai_compatible", { baseUrl: "http://x/v1" }), req)).truncated).toBe(true);
    stub(json({ message: { content: "x" }, done_reason: "length" }));
    expect((await chat(cfg("ollama"), req)).truncated).toBe(true);
    stub(json({ content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }));
    expect((await chat(cfg("anthropic"), req)).truncated).toBe(false);
  });

  it("retries with tool_choice auto when the model refuses forced tool use", async () => {
    let n = 0;
    const f = stub(() =>
      n++ === 0
        ? json({ error: { message: 'tool_choice: type "tool" and "any" are not supported for this model.' } }, 400)
        : json({ content: [{ type: "tool_use", name: "submit_result", input: { a: "ok" } }], stop_reason: "tool_use" }),
    );
    const r = await chat(cfg("anthropic"), { ...req, jsonSchema: schema });
    expect(f).toHaveBeenCalledTimes(2);
    expect(lastCall(f).body.tool_choice).toEqual({ type: "auto" });
    expect(lastCall(f).body.system).toContain("submit_result");
    expect(JSON.parse(r.text)).toEqual({ a: "ok" });
  });
});

describe("temperature fallback", () => {
  it("retries once without temperature when the provider refuses it", async () => {
    let n = 0;
    const f = stub(() =>
      n++ === 0
        ? json({ error: { message: "Unsupported parameter: 'temperature' is not supported with this model." } }, 400)
        : json({ output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] }),
    );
    const r = await chat(cfg("openai"), { ...req, temperature: 0.4 });
    expect(f).toHaveBeenCalledTimes(2);
    const first = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(first[1].body as string).temperature).toBe(0.4);
    expect(lastCall(f).body.temperature).toBeUndefined();
    expect(r.text).toBe("ok");
  });

  it("does not retry other 400 errors", async () => {
    const f = stub(() => json({ error: { message: "max_output_tokens too large" } }, 400));
    await expect(chat(cfg("openai"), { ...req, temperature: 0.4 })).rejects.toBeInstanceOf(ProviderError);
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe("Ollama and OpenAI-compatible", () => {
  it("Ollama posts to /api/chat with stream:false and format", async () => {
    const f = stub(json({ message: { content: "out" }, prompt_eval_count: 3, eval_count: 2 }));
    const r = await chat(cfg("ollama", { apiKey: null }), { ...req, jsonSchema: schema });
    const c = lastCall(f);
    expect(c.url).toBe("http://localhost:11434/api/chat");
    expect(c.body.stream).toBe(false);
    expect(c.body.format).toEqual(schema);
    expect(c.body.options.num_predict).toBe(100);
    expect(c.body.messages.map((m: { role: string }) => m.role)).toEqual(["system", "user"]);
    expect(r).toMatchObject({ text: "out", inputTokens: 3, outputTokens: 2 });
  });

  it("compatible posts to /chat/completions and requires an explicit base URL", async () => {
    const f = stub(json({ choices: [{ message: { content: "c" } }], usage: { prompt_tokens: 1, completion_tokens: 2 } }));
    const r = await chat(cfg("openai_compatible", { baseUrl: "http://llm.local:8000/v1" }), { ...req, jsonSchema: schema });
    const c = lastCall(f);
    expect(c.url).toBe("http://llm.local:8000/v1/chat/completions");
    expect(c.body.response_format).toEqual({ type: "json_object" });
    expect(c.body.messages[0].content).toContain("JSON");
    expect(r).toMatchObject({ text: "c", inputTokens: 1, outputTokens: 2 });
    expect(() => baseUrlFor(cfg("openai_compatible"))).toThrow(ProviderError);
  });
});

describe("errors", () => {
  it.each([
    [429, true],
    [500, true],
    [503, true],
    [400, false],
    [401, false],
    [404, false],
  ])("HTTP %i => retryable %s", async (status, retryable) => {
    stub(() => json({ error: { message: "nope" } }, status));
    const err = (await chat(cfg("openai"), req).catch((e) => e)) as ProviderError;
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.status).toBe(status);
    expect(err.retryable).toBe(retryable);
    expect(err.message).toContain("nope");
  });

  it("network failure is retryable with no status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))));
    const err = (await chat(cfg("ollama"), req).catch((e) => e)) as ProviderError;
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.retryable).toBe(true);
    expect(err.status).toBeNull();
  });

  it("non-JSON success bodies are errors", async () => {
    stub(new Response("<html>", { status: 200 }));
    await expect(chat(cfg("openai"), req)).rejects.toBeInstanceOf(ProviderError);
  });

  it("does not follow redirects", async () => {
    const f = stub(json({ output: [] }));
    await chat(cfg("openai"), req);
    expect((lastCall(f).init as RequestInit).redirect).toBe("error");
  });
});

describe("listModels", () => {
  it("openai: GET /models sorted, bearer auth", async () => {
    const f = stub(json({ data: [{ id: "z" }, { id: "a" }] }));
    expect(await listModels(cfg("openai"))).toEqual(["a", "z"]);
    expect(lastCall(f).url).toBe("https://api.openai.com/v1/models");
    expect(lastCall(f).headers.Authorization).toBe("Bearer key-123");
  });
  it("compatible: GET {base}/models", async () => {
    const f = stub(json({ data: [{ id: "m" }] }));
    expect(await listModels(cfg("openai_compatible", { baseUrl: "http://x/v1" }))).toEqual(["m"]);
    expect(lastCall(f).url).toBe("http://x/v1/models");
  });
  it("anthropic: GET /models with x-api-key", async () => {
    const f = stub(json({ data: [{ id: "claude-a" }, { id: "claude-b" }] }));
    expect(await listModels(cfg("anthropic"))).toEqual(["claude-a", "claude-b"]);
    expect(lastCall(f).url).toBe("https://api.anthropic.com/v1/models?limit=100");
    expect(lastCall(f).headers["x-api-key"]).toBe("key-123");
  });
  it("ollama: GET /api/tags", async () => {
    const f = stub(json({ models: [{ name: "llama3" }, { name: "gemma" }] }));
    expect(await listModels(cfg("ollama"))).toEqual(["gemma", "llama3"]);
    expect(lastCall(f).url).toBe("http://localhost:11434/api/tags");
  });
  it("propagates auth failures as non-retryable", async () => {
    stub(() => json({ error: { message: "bad key" } }, 401));
    const err = (await listModels(cfg("openai")).catch((e) => e)) as ProviderError;
    expect(err.retryable).toBe(false);
  });
});
