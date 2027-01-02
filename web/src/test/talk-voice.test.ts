import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb } from "./db";
import type { Db } from "@/db";
import { currentTenant, runAsTenant, type Tenant } from "@/db/tenant";
import { jobs } from "@/db/schema";
import { Worker } from "@/server/jobs/worker";
import { handlers } from "@/server/jobs/handlers";
import { requestSpeech, sentencesOf, speakForTalk, speechKey, speechPath, talkVoiceOf } from "@/server/talk/voice";

let db: Db;
let close: () => Promise<void>;
let tmp: string;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aura-voice-"));
  process.env.AURA_DATA_DIR = tmp;
});
afterAll(async () => {
  await close();
  await fs.rm(tmp, { recursive: true, force: true });
});
beforeEach(async () => {
  await db.delete(jobs);
});

const speakJobs = () => db.select().from(jobs).where(eq(jobs.kind, "talk.speak"));
const wavOf = (n: number) => Uint8Array.from({ length: n }, (_, i) => i % 256);

describe("Talk voice (Kokoro)", () => {
  it("uses the News Shorts voice, or the default when none (or an unknown one) is set", () => {
    expect(talkVoiceOf({ newsShorts: { voice: "af_heart" } })).toBe("af_heart");
    expect(talkVoiceOf({ newsShorts: {} })).toBe("am_michael");
    expect(talkVoiceOf({ newsShorts: { voice: "robot" } })).toBe("am_michael");
  });

  it("splits text into sentences for natural pauses", () => {
    expect(sentencesOf("Sales rose. Why? Ads worked!")).toEqual(["Sales rose.", "Why?", "Ads worked!"]);
    expect(sentencesOf("No stop at the end")).toEqual(["No stop at the end"]);
    expect(sentencesOf("...")).toEqual(["..."]);
  });

  it("the worker makes a clip once, then serves it from the cache", async () => {
    const calls: { sentences: string[]; voice: string }[] = [];
    const say = async (sentences: string[], voice: string) => (calls.push({ sentences, voice }), { wav: wavOf(64), durationS: 1.24 });
    const input = { organizationId: 7, text: "Hello there. Sales are up.", voice: "bf_emma" };
    const first = await speakForTalk(input, say);
    expect(first).toMatchObject({ cached: false, durationS: 1.2 });
    expect(calls).toEqual([{ sentences: ["Hello there.", "Sales are up."], voice: "bf_emma" }]);
    const file = speechPath(7, speechKey(input.text, input.voice));
    expect(file.startsWith(path.join(tmp, "voice", "7"))).toBe(true);
    expect((await fs.readFile(file)).length).toBe(64);
    expect(await speakForTalk(input, say)).toMatchObject({ cached: true });
    expect(calls).toHaveLength(1);
    expect(() => speechPath(7, "../x")).toThrow();
  });

  it("the web server waits for the worker's job and returns the WAV", async () => {
    const input = { organizationId: 3, text: `Fresh answer ${Date.now()}.`, voice: "am_michael" };
    const worker = new Worker(db, {
      handlers: { "talk.speak": async ({ job }) => speakForTalk(job.payload as typeof input, async () => ({ wav: wavOf(32), durationS: 1 })) },
      pollMs: 20,
      log: () => {},
    });
    worker.start();
    // The route runs as the organisation; the job has no organisation, which row-level security shows only to the
    // system context, so every query on it must run there (production refused the insert otherwise).
    const seen: (Tenant | null)[] = [];
    const watched = new Proxy(db, {
      get(t, p, r) {
        if (p === "insert" || p === "select") seen.push(currentTenant());
        return Reflect.get(t, p, r);
      },
    });
    try {
      const r = await runAsTenant(3, () => requestSpeech(watched, input, { pollMs: 20, timeoutMs: 10_000 }));
      expect(seen.length).toBeGreaterThan(1);
      expect(new Set(seen)).toEqual(new Set(["system"]));
      expect(r.ok && r.wav.length).toBe(32);
      const [job] = await speakJobs();
      // Not tied to the organisation, so Emergency stop does not silence the answers.
      expect(job).toMatchObject({ kind: "talk.speak", status: "succeeded", organizationId: null, priority: 20 });
    } finally {
      await worker.stop(1000);
    }
    // Cached now: no new job.
    expect((await requestSpeech(db, input)).ok).toBe(true);
    expect(await speakJobs()).toHaveLength(1);
  });

  it("explains a missing voice, and gives up politely when the worker is busy", async () => {
    const worker = new Worker(db, {
      handlers: {
        "talk.speak": async () => {
          throw new Error("Cannot find package 'kokoro-js'");
        },
      },
      pollMs: 20,
      log: () => {},
    });
    worker.start();
    try {
      const r = await requestSpeech(db, { organizationId: 3, text: "Missing voice.", voice: "am_michael" }, { pollMs: 20, timeoutMs: 10_000 });
      expect(r).toMatchObject({ ok: false, status: 503 });
      expect(!r.ok && r.message).toMatch(/not installed/);
    } finally {
      await worker.stop(1000);
    }
    const busy = await requestSpeech(db, { organizationId: 3, text: "Nobody is working.", voice: "am_michael" }, { pollMs: 20, timeoutMs: 100 });
    expect(busy).toMatchObject({ ok: false, status: 504 });
  });

  it("is registered as a worker job", () => {
    expect(typeof handlers["talk.speak"]).toBe("function");
  });
});
