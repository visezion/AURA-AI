import { describe, expect, it } from "vitest";
import { PlanSchema } from "@/server/agents/strategy";
import { clipText } from "@/server/agents/util";
import { toJsonSchema } from "@/server/ai/gateway";

describe("clipText", () => {
  it("keeps short text, cuts long text at a sentence end, else at a word", () => {
    expect(clipText("  short  ", 10)).toBe("short");
    expect(clipText("First sentence is here. Second one is much longer than allowed.", 40)).toBe("First sentence is here.");
    const cut = clipText("one two three four five six seven eight nine ten", 20);
    expect(cut.length).toBeLessThanOrEqual(20);
    expect(cut.endsWith("…")).toBe(true);
  });
});

describe("PlanSchema", () => {
  const plan = {
    icp: "IT admins",
    positioning: "A".repeat(250) + ". " + "B".repeat(400),
    valueProps: ["a", "b", "c", "d", "e", "f", "g"],
    channels: [{ channel: "mastodon", why: "free" }],
    objectives: [],
    posts: [{ channel: "mastodon", angle: "introduce", topic: "Introducing it", dayOffset: 0 }],
    lessonsApplied: [],
  };

  it("trims a slightly long answer instead of rejecting the whole plan", () => {
    const r = PlanSchema.safeParse(plan);
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.positioning.length).toBeLessThanOrEqual(400);
      expect(r.data.positioning).toBe("A".repeat(250) + ".");
      expect(r.data.valueProps).toHaveLength(5);
    }
  });

  it("still rejects missing or wrongly typed fields", () => {
    expect(PlanSchema.safeParse({ ...plan, positioning: "" }).success).toBe(false);
    expect(PlanSchema.safeParse({ ...plan, posts: [] }).success).toBe(false);
    expect(PlanSchema.safeParse({ ...plan, channels: [{ channel: "myspace", why: "" }] }).success).toBe(false);
  });

  it("produces a JSON schema for the model that states the limits", () => {
    const js = JSON.stringify(toJsonSchema(PlanSchema));
    expect(js).toContain("At most 400 characters");
    expect(js).toContain("At most 30 items");
  });
});
