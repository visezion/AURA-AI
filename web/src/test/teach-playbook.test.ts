import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { createTestDb, makeOrg, makeProduct, makeUser } from "./db";
import type { Db } from "@/db";
import { aiModels, aiProviders, assistantMessages, knowledge, playbookItems, posts } from "@/db/schema";

let db: Db;
let close: () => Promise<void>;
let session: { user: { id: number }; organization: { id: number }; role: string };

vi.mock("@/db", async (orig) => ({ ...(await orig<typeof import("@/db")>()), getDb: async () => db, getSystemDb: async () => db }));
vi.mock("@/server/auth", () => ({ requireSession: async () => session }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));

import { runAI } from "@/server/ai/gateway";
import { productBrief } from "@/server/agents/framework";
import { addRule, approvedPlaybook, formatPlaybook, playbookPromptBlock, ruleFromMessage } from "@/server/teach/playbook";
import { askAgents } from "@/app/(app)/talk/actions";
import { approveAllPending, markPostExample } from "@/app/(app)/teach/actions";

beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());
afterEach(() => vi.unstubAllGlobals());

describe("ruleFromMessage", () => {
  it("turns 'remember' messages into rules", () => {
    expect(ruleFromMessage("remember: we never use discounts in headlines")).toBe("We never use discounts in headlines");
    expect(ruleFromMessage("Remember that our customers are small clinic owners")).toBe("Our customers are small clinic owners");
    expect(ruleFromMessage("Please remember, always add a call to action")).toBe("Always add a call to action");
    expect(ruleFromMessage("rule: no emojis on LinkedIn")).toBe("No emojis on LinkedIn");
    expect(ruleFromMessage("From now on, write in British English")).toBe("From now on, write in British English");
    expect(ruleFromMessage("from now on never mention competitors")).toBe("Never mention competitors");
  });

  it("ignores ordinary questions", () => {
    expect(ruleFromMessage("What did we publish yesterday?")).toBeNull();
    expect(ruleFromMessage("Do you remember what we posted?")).toBeNull();
    expect(ruleFromMessage("remember")).toBeNull();
    expect(ruleFromMessage("remember when we posted about pricing?")).toBeNull();
    expect(ruleFromMessage("note the posting time is wrong")).toBeNull();
    expect(ruleFromMessage("Remember to post daily")).toBe("Post daily");
  });
});

describe("playbook", () => {
  it("dedupes rules and scopes them to the product", async () => {
    const org = await makeOrg(db);
    const p1 = await makeProduct(db, org.id, { name: "One" });
    const p2 = await makeProduct(db, org.id, { name: "Two" });
    expect(await addRule(db, { organizationId: org.id, text: "Never use discounts in headlines" })).not.toBeNull();
    expect(await addRule(db, { organizationId: org.id, text: "never use discounts in HEADLINES" })).toBeNull();
    await addRule(db, { organizationId: org.id, productId: p1.id, text: "Speak to clinic owners" });
    await db.insert(playbookItems).values({ organizationId: org.id, kind: "principle", status: "pending", text: "Lead with the pain", createdBy: "material" });

    const forP1 = await approvedPlaybook(db, org.id, p1.id);
    const forP2 = await approvedPlaybook(db, org.id, p2.id);
    expect(forP1.map((i) => i.text).sort()).toEqual(["Never use discounts in headlines", "Speak to clinic owners"]);
    expect(forP2.map((i) => i.text)).toEqual(["Never use discounts in headlines"]);
    // Pending points are never used.
    expect(forP1.some((i) => i.text === "Lead with the pain")).toBe(false);
  });

  it("formats rules, principles and examples, and is empty without items", async () => {
    expect(formatPlaybook([])).toBe("");
    const org = await makeOrg(db);
    expect(await playbookPromptBlock(db, org.id, null)).toBe("");
    await addRule(db, { organizationId: org.id, text: "No emojis" });
    await db.insert(playbookItems).values([
      { organizationId: org.id, kind: "principle", text: "Lead with the pain", detail: "Open with the customer's problem" },
      { organizationId: org.id, kind: "like", text: "Loved post text", detail: "linkedin" },
      { organizationId: org.id, kind: "dislike", text: "Hated post text", detail: "x" },
    ]);
    const block = await playbookPromptBlock(db, org.id, null);
    expect(block).toContain("OWNER'S MARKETING PLAYBOOK");
    expect(block).toContain("- No emojis");
    expect(block).toContain("Lead with the pain (Open with the customer's problem)");
    expect(block).toContain('[linkedin] """Loved post text"""');
    expect(block).toMatch(/Never write like these:\n- \[x\] """Hated post text"""/);
  });
});

describe("runAI adds the playbook", () => {
  const ollamaReply = () =>
    new Response(JSON.stringify({ message: { content: "done" }, prompt_eval_count: 1, eval_count: 1 }), { status: 200, headers: { "content-type": "application/json" } });

  async function setup() {
    const org = await makeOrg(db);
    const [provider] = await db.insert(aiProviders).values({ organizationId: org.id, kind: "ollama", name: "p", billing: "free", maxRetries: 0, baseUrl: "http://localhost:11434" }).returning();
    await db.insert(aiModels).values({ organizationId: org.id, providerId: provider.id, model: "m1", maxOutputTokens: 500 });
    await addRule(db, { organizationId: org.id, text: "Never use discounts in headlines" });
    return org;
  }
  const systemOf = (fetchMock: ReturnType<typeof vi.fn>) => {
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [unknown, RequestInit])[1].body as string);
    return JSON.stringify(body.messages ?? body.system);
  };

  it("in every call's system prompt", async () => {
    const org = await setup();
    const fetchMock = vi.fn(async () => ollamaReply());
    vi.stubGlobal("fetch", fetchMock);
    const res = await runAI(db, { organizationId: org.id, agent: "content", purpose: "t", system: "sys", prompt: "go" });
    expect(res.ok).toBe(true);
    expect(systemOf(fetchMock)).toContain("Never use discounts in headlines");
  });

  it("but not when the call opts out", async () => {
    const org = await setup();
    const fetchMock = vi.fn(async () => ollamaReply());
    vi.stubGlobal("fetch", fetchMock);
    await runAI(db, { organizationId: org.id, agent: "content", purpose: "t", system: "sys", prompt: "go", playbook: false });
    expect(systemOf(fetchMock)).not.toContain("Never use discounts in headlines");
  });
});

describe("owner knowledge reaches the writers", () => {
  it("productBrief lists hand-added items first, even with many agent items", async () => {
    const org = await makeOrg(db);
    const product = await makeProduct(db, org.id);
    await db.insert(knowledge).values(
      Array.from({ length: 45 }, (_, i) => ({ organizationId: org.id, productId: product.id, kind: "fact" as const, title: `agent fact ${i}`, confidence: 90, createdBy: "agent:market" })),
    );
    await db.insert(knowledge).values({ organizationId: org.id, productId: product.id, kind: "competitor", title: "Owner note: rival X is cheaper", confidence: 40, createdBy: "user" });
    const brief = await productBrief(db, org.id, product);
    expect(brief).toContain("Owner note: rival X is cheaper");
    expect(brief.indexOf("Owner note")).toBeLessThan(brief.indexOf("agent fact"));
  });
});

describe("teach by talking and by example", () => {
  let orgId: number;
  let productId: number;
  let userId: number;
  beforeEach(async () => {
    const org = await makeOrg(db);
    orgId = org.id;
    userId = (await makeUser(db, org.id)).id;
    productId = (await makeProduct(db, org.id)).id;
    session = { user: { id: userId }, organization: { id: orgId }, role: "admin" };
  });

  it("a 'remember' message in Talk saves an approved rule and answers without AI", async () => {
    const res = await askAgents({ question: "remember: we never use discounts in headlines" });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.assistant.content).toContain("saved this as a rule for every product");
    const rules = await db.select().from(playbookItems).where(eq(playbookItems.organizationId, orgId));
    expect(rules).toMatchObject([{ kind: "rule", status: "approved", createdBy: "talk", text: "We never use discounts in headlines", productId: null }]);
    const again = await askAgents({ question: "Remember: we never use discounts in headlines", productId: null });
    if (again.ok) expect(again.assistant.content).toContain("already have that rule");
  });

  it("viewers cannot teach rules", async () => {
    session = { ...session, role: "viewer" };
    const res = await askAgents({ question: "remember: be funny", productId });
    if (res.ok) expect(res.assistant.content).toMatch(/Only editors/);
    expect(await db.select().from(playbookItems).where(eq(playbookItems.organizationId, orgId))).toHaveLength(0);
    const msgs = await db.select().from(assistantMessages).where(eq(assistantMessages.organizationId, orgId));
    expect(msgs).toHaveLength(2);
  });

  it("marks posts as liked/disliked, toggles, and switches", async () => {
    const [post] = await db.insert(posts).values({ organizationId: orgId, productId, channel: "linkedin", body: "Our best post", status: "published" }).returning();
    const marks = () => db.select().from(playbookItems).where(and(eq(playbookItems.organizationId, orgId), eq(playbookItems.postId, post.id)));
    await markPostExample(post.id, "like");
    expect(await marks()).toMatchObject([{ kind: "like", text: "Our best post", detail: "linkedin", status: "approved" }]);
    await markPostExample(post.id, "dislike");
    expect(await marks()).toMatchObject([{ kind: "dislike" }]);
    await markPostExample(post.id, "dislike");
    expect(await marks()).toHaveLength(0);
  });

  it("cannot mark another organization's post", async () => {
    const other = await makeOrg(db);
    const otherProduct = await makeProduct(db, other.id);
    const [post] = await db.insert(posts).values({ organizationId: other.id, productId: otherProduct.id, channel: "x", body: "theirs", status: "draft" }).returning();
    await expect(markPostExample(post.id, "like")).rejects.toThrow(/not found/);
  });

  it("approve all only touches this organization's pending points", async () => {
    const other = await makeOrg(db);
    await db.insert(playbookItems).values([
      { organizationId: orgId, kind: "principle", status: "pending", text: "mine" },
      { organizationId: other.id, kind: "principle", status: "pending", text: "theirs" },
    ]);
    await approveAllPending(null);
    const all = await db.select().from(playbookItems).where(eq(playbookItems.kind, "principle"));
    expect(all.find((i) => i.text === "mine")?.status).toBe("approved");
    expect(all.find((i) => i.text === "theirs")?.status).toBe("pending");
  });
});
