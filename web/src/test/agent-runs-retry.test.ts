import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, makeOrg } from "./db";
import type { Db } from "@/db";
import { agentRuns } from "@/db/schema";
import { finishRun, startRun } from "@/server/agents/framework";

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => ({ db, close } = await createTestDb()));
afterAll(async () => close());

describe("agent runs of retried jobs", () => {
  it("closes the interrupted attempt's run when the job starts again", async () => {
    const org = await makeOrg(db);
    const input = { organizationId: org.id, jobId: 4242, agent: "sales" as const, task: "Discover" };
    const first = await startRun(db, input); // the worker died here
    const other = await startRun(db, { ...input, task: "Something else" });
    const second = await startRun(db, input);
    await finishRun(db, second, { status: "succeeded", summary: "done" });
    const byId = async (id: number) => (await db.select().from(agentRuns).where(eq(agentRuns.id, id)))[0]!;
    expect((await byId(first.id)).status).toBe("failed");
    expect((await byId(first.id)).finishedAt).not.toBeNull();
    expect((await byId(other.id)).status).toBe("running");
    expect((await byId(second.id)).status).toBe("succeeded");
  });
});
