import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { createTestDb, makeOrg } from "./db";
import type { Db } from "@/db";
import { aiModels, aiProviders, aiUsage, organizations, type AiModel, type AiProvider } from "@/db/schema";
import { costOf, reserveBudget, runAI } from "@/server/ai/gateway";

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());
afterEach(() => vi.unstubAllGlobals());

async function setupRoute(opts: { billing: "paid" | "free"; in?: number; out?: number; daily?: number; monthly?: number; kind?: AiProvider["kind"] }) {
  const org = await makeOrg(db, { aiDailyBudgetMicros: opts.daily ?? 0, aiMonthlyBudgetMicros: opts.monthly ?? 0 });
  const [provider] = await db
    .insert(aiProviders)
    .values({ organizationId: org.id, kind: opts.kind ?? "openai", name: "p", billing: opts.billing, maxRetries: 0, baseUrl: opts.kind === "ollama" ? "http://localhost:11434" : "" })
    .returning();
  const [model] = await db
    .insert(aiModels)
    .values({ organizationId: org.id, providerId: provider.id, model: "m1", inputPricePerMTokMicros: opts.in ?? 0, outputPricePerMTokMicros: opts.out ?? 0, maxOutputTokens: 500 })
    .returning();
  return { org, provider, model };
}

const reserve = (r: { org: { id: number }; provider: AiProvider; model: AiModel }, estimateMicros: number) =>
  reserveBudget(db, { organizationId: r.org.id, agent: "content", purpose: "test", route: { provider: r.provider, model: r.model }, estimateMicros });

describe("reserveBudget", () => {
  it("refuses paid models when budgets are 0", async () => {
    const r = await setupRoute({ billing: "paid", in: 1_000_000, out: 2_000_000 });
    const res = await reserve(r, 100);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toMatch(/\$0/);
  });

  it("allows a paid call within the daily budget and records a reservation", async () => {
    const r = await setupRoute({ billing: "paid", in: 1_000_000, out: 2_000_000, daily: 1_000_000, monthly: 10_000_000 });
    const res = await reserve(r, 500_000);
    expect(res.ok).toBe(true);
    if (res.ok) {
      const [u] = await db.select().from(aiUsage).where(eq(aiUsage.id, res.usageId));
      expect(u.status).toBe("reserved");
      expect(u.costMicros).toBe(500_000);
    }
  });

  it("refuses when the estimate exceeds the remaining daily budget", async () => {
    const r = await setupRoute({ billing: "paid", in: 1_000_000, out: 2_000_000, daily: 1_000_000, monthly: 10_000_000 });
    expect((await reserve(r, 600_000)).ok).toBe(true);
    const second = await reserve(r, 600_000);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.message).toMatch(/Today/);
  });

  it("refuses when the monthly budget would be exceeded", async () => {
    const r = await setupRoute({ billing: "paid", in: 1_000_000, out: 2_000_000, daily: 10_000_000, monthly: 1_000_000 });
    const res = await reserve(r, 2_000_000);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toMatch(/month/);
  });

  it("refuses a paid model with zero prices", async () => {
    const r = await setupRoute({ billing: "paid", daily: 1_000_000, monthly: 1_000_000 });
    const res = await reserve(r, 1);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toMatch(/not set/);
  });

  it("allows a free provider with a $0 budget and records zero cost", async () => {
    const r = await setupRoute({ billing: "free", kind: "ollama" });
    const res = await reserve(r, 5_000_000);
    expect(res.ok).toBe(true);
    if (res.ok) expect((await db.select().from(aiUsage).where(eq(aiUsage.id, res.usageId)))[0].costMicros).toBe(0);
  });

  it("refuses under emergency stop and for unknown organizations", async () => {
    const r = await setupRoute({ billing: "free", kind: "ollama" });
    await db.update(organizations).set({ emergencyStop: true }).where(eq(organizations.id, r.org.id));
    expect((await reserve(r, 1)).ok).toBe(false);
    expect((await reserve({ ...r, org: { id: 999_999 } }, 1)).ok).toBe(false);
  });

  it("concurrency: a daily budget for exactly 3 reservations admits exactly 3 of 10", async () => {
    const r = await setupRoute({ billing: "paid", in: 1_000_000, out: 2_000_000, daily: 1_000_000, monthly: 100_000_000 });
    const results = await Promise.all(Array.from({ length: 10 }, () => reserve(r, 300_000)));
    expect(results.filter((x) => x.ok)).toHaveLength(3);
    const rows = await db.select().from(aiUsage).where(eq(aiUsage.organizationId, r.org.id));
    expect(rows).toHaveLength(3);
    expect(rows.reduce((s, u) => s + u.costMicros, 0)).toBe(900_000);
  });
});

describe("costOf", () => {
  it("converts price per million tokens to micro-dollars, rounding up", () => {
    expect(costOf({ inputPricePerMTokMicros: 3_000_000, outputPricePerMTokMicros: 15_000_000 }, 1000, 1000)).toBe(18_000);
    expect(costOf({ inputPricePerMTokMicros: 1, outputPricePerMTokMicros: 1 }, 1, 0)).toBe(1);
    expect(costOf({ inputPricePerMTokMicros: 0, outputPricePerMTokMicros: 0 }, 1000, 1000)).toBe(0);
  });
});

const schema = z.object({ title: z.string(), score: z.number() });
const call = (orgId: number) => ({ organizationId: orgId, agent: "content" as const, purpose: "t", system: "sys", prompt: "go", schema });
const ollamaReply = (content: string) =>
  new Response(JSON.stringify({ message: { content }, prompt_eval_count: 12, eval_count: 7 }), { status: 200, headers: { "content-type": "application/json" } });

describe("runAI", () => {
  it("returns not_configured when no models exist", async () => {
    const org = await makeOrg(db);
    const res = await runAI(db, call(org.id));
    expect(res).toMatchObject({ ok: false, reason: "not_configured" });
  });

  it("returns stopped under emergency stop", async () => {
    const org = await makeOrg(db, { emergencyStop: true });
    expect(await runAI(db, call(org.id))).toMatchObject({ ok: false, reason: "stopped" });
  });

  it("returns schema-validated data from an Ollama provider and records usage", async () => {
    const r = await setupRoute({ billing: "free", kind: "ollama" });
    const fetchMock = vi.fn(async () => ollamaReply('Sure! {"title":"Hello","score":7}'));
    vi.stubGlobal("fetch", fetchMock);
    const res = await runAI(db, call(r.org.id));
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data).toEqual({ title: "Hello", score: 7 });
      expect(res.costMicros).toBe(0);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [unknown, RequestInit])[1].body as string);
    expect(body.system ?? body.messages[0].content).toContain("untrusted");
    const [u] = await db.select().from(aiUsage).where(eq(aiUsage.organizationId, r.org.id));
    expect(u).toMatchObject({ status: "ok", inputTokens: 12, outputTokens: 7, model: "m1", providerKind: "ollama" });
  });

  it("repairs once: invalid first answer, valid second", async () => {
    const r = await setupRoute({ billing: "free", kind: "ollama" });
    const fetchMock = vi.fn().mockResolvedValueOnce(ollamaReply("nope")).mockResolvedValueOnce(ollamaReply('{"title":"ok","score":1}'));
    vi.stubGlobal("fetch", fetchMock);
    const res = await runAI(db, call(r.org.id));
    expect(res.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [u] = await db.select().from(aiUsage).where(eq(aiUsage.organizationId, r.org.id));
    expect(u.status).toBe("ok");
    expect(u.inputTokens).toBe(24);
  });

  it("invalid JSON twice => ok:false and usage status error", async () => {
    const r = await setupRoute({ billing: "free", kind: "ollama" });
    const fetchMock = vi.fn(async () => ollamaReply("still not json"));
    vi.stubGlobal("fetch", fetchMock);
    const res = await runAI(db, call(r.org.id));
    expect(res.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [u] = await db.select().from(aiUsage).where(eq(aiUsage.organizationId, r.org.id));
    expect(u.status).toBe("error");
    expect(u.error).toBeTruthy();
  });

  it("a cut-off answer is never used and is not repaired", async () => {
    const r = await setupRoute({ billing: "free", kind: "ollama" });
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ message: { content: "The post starts well but" }, done_reason: "length", eval_count: 50 }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const res = await runAI(db, { ...call(r.org.id), schema: undefined });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toMatch(/cut off/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [u] = await db.select().from(aiUsage).where(eq(aiUsage.organizationId, r.org.id));
    expect(u).toMatchObject({ status: "error", outputTokens: 50 });
  });

  it("schema mismatch is also treated as invalid", async () => {
    const r = await setupRoute({ billing: "free", kind: "ollama" });
    vi.stubGlobal("fetch", vi.fn(async () => ollamaReply('{"title":1}')));
    const res = await runAI(db, call(r.org.id));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toMatch(/expected format/);
  });

  it("reports budget refusal for a paid model with $0 budget and never calls the provider", async () => {
    const r = await setupRoute({ billing: "paid", in: 1_000_000, out: 1_000_000 });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const res = await runAI(db, call(r.org.id));
    expect(res).toMatchObject({ ok: false, reason: "budget" });
    expect(fetchMock).not.toHaveBeenCalled();
    const [u] = await db.select().from(aiUsage).where(eq(aiUsage.organizationId, r.org.id));
    expect(u.status).toBe("blocked");
  });

  it("charges paid models by actual tokens", async () => {
    const r = await setupRoute({ billing: "paid", kind: "ollama", in: 1_000_000, out: 2_000_000, daily: 10_000_000, monthly: 10_000_000 });
    vi.stubGlobal("fetch", vi.fn(async () => ollamaReply('{"title":"x","score":1}')));
    const res = await runAI(db, call(r.org.id));
    expect(res.ok).toBe(true);
    const [u] = await db.select().from(aiUsage).where(eq(aiUsage.organizationId, r.org.id));
    expect(u.costMicros).toBe(12 + 14);
  });
});
