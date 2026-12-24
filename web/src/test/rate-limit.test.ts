import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createTestDb } from "./db";
import type { Db } from "@/db";
import { rateLimit } from "@/server/rate-limit";

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());

describe("rateLimit", () => {
  it("allows up to the limit then blocks", async () => {
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await rateLimit(db, "k1", 3, 60));
    expect(results).toEqual([true, true, true, false, false]);
  });

  it("keys are independent", async () => {
    for (let i = 0; i < 4; i++) await rateLimit(db, "k2", 3, 60);
    expect(await rateLimit(db, "k3", 3, 60)).toBe(true);
  });

  it("resets after the window expires", async () => {
    for (let i = 0; i < 4; i++) await rateLimit(db, "k4", 3, 60);
    expect(await rateLimit(db, "k4", 3, 60)).toBe(false);
    await db.execute(sql`update rate_limits set window_start = now() - interval '2 minutes' where key = 'k4'`);
    expect(await rateLimit(db, "k4", 3, 60)).toBe(true);
    expect(await rateLimit(db, "k4", 3, 60)).toBe(true);
    expect(await rateLimit(db, "k4", 3, 60)).toBe(true);
    expect(await rateLimit(db, "k4", 3, 60)).toBe(false);
  });
});
