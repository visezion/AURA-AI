import { describe, expect, it } from "vitest";
import {
  evaluateConsequential,
  evaluateEmail,
  evaluatePublish,
  extractNumericClaims,
  localOnlyLinks,
  similarity,
  bannedPhrases,
  type EmailFacts,
  type OrgState,
  AUTONOMY_LEVELS,
  autonomyLabel,
  canRunExperiments,
  type PublishFacts,
} from "@/server/policy";

const org = (o: Partial<OrgState> = {}): OrgState => ({ mode: "autonomous", paused: false, emergencyStop: false, autonomyLevel: 3, zeroBudget: false, ...o });
const pub = (o: Partial<PublishFacts> = {}): PublishFacts => ({
  text: "We shipped a calmer inbox for small teams this week.",
  channel: "mastodon",
  connectorOperational: true,
  channelSupportsApi: true,
  recentTexts: [],
  postsToday: 0,
  dailyLimit: 5,
  unverifiedClaims: [],
  maxLength: 500,
  ...o,
});
const mail = (o: Partial<EmailFacts> = {}): EmailFacts => ({
  consent: true,
  leadStatus: "new",
  contactCount: 0,
  maxContacts: 3,
  lastContactedAt: null,
  minDaysBetween: 3,
  connectorOperational: true,
  hasUnsubscribeLink: true,
  ...o,
});

describe("local-only links", () => {
  it("finds links that only work on this computer or a private network", () => {
    expect(localOnlyLinks("see http://localhost:3000/l/abc and https://github.com/visezion/mailbridge")).toEqual(["http://localhost:3000/l/abc"]);
    expect(localOnlyLinks("http://127.0.0.1/x http://192.168.1.5/y http://172.20.0.1 http://10.0.0.2/z http://box.local/a")).toHaveLength(5);
    expect(localOnlyLinks("https://172.15.0.1/ok https://example.com https://aura.example.org/l/abc")).toEqual([]);
  });

  it("blocks a real post with a local link, but not a safe-test simulation", () => {
    const text = "MailBridge is out: http://localhost:3000/l/aNSm2x8f";
    for (const mode of ["autonomous", "assisted", "manual"] as const) {
      const r = evaluatePublish(org({ mode }), pub({ text }));
      expect(r.decision).toBe("deny");
      expect(r.reasons.join(" ")).toMatch(/only works on this computer/);
    }
    expect(evaluatePublish(org({ mode: "safe_test" }), pub({ text })).decision).toBe("simulate");
    expect(evaluatePublish(org(), pub({ text: "MailBridge is out: https://github.com/visezion/mailbridge" })).decision).toBe("allow");
  });
});

describe("evaluatePublish", () => {
  it("denies under emergency stop or pause regardless of mode", () => {
    expect(evaluatePublish(org({ emergencyStop: true }), pub()).decision).toBe("deny");
    expect(evaluatePublish(org({ paused: true }), pub()).decision).toBe("deny");
    expect(evaluatePublish(org({ paused: true, mode: "safe_test" }), pub()).decision).toBe("deny");
  });

  it("maps modes when everything is fine", () => {
    expect(evaluatePublish(org({ mode: "safe_test" }), pub()).decision).toBe("simulate");
    expect(evaluatePublish(org({ mode: "manual" }), pub()).decision).toBe("manual");
    expect(evaluatePublish(org({ mode: "assisted" }), pub()).decision).toBe("needs_approval");
    expect(evaluatePublish(org({ mode: "autonomous" }), pub()).decision).toBe("allow");
  });

  it.each(["Our tool is 100% accurate.", "Guaranteed results in a week", "We promise zero data loss", "It will never fail you", "Act now to save"])(
    "denies banned phrase: %s",
    (text) => {
      const r = evaluatePublish(org(), pub({ text }));
      expect(r.decision).toBe("deny");
      expect(r.reasons.join(" ")).toMatch(/Blocked wording/);
    },
  );

  it("banned phrase beats safe_test (hard problems are never simulated)", () => {
    expect(evaluatePublish(org({ mode: "safe_test" }), pub({ text: "guaranteed growth" })).decision).toBe("deny");
  });

  it("denies near-duplicates (similarity >= 0.6) but allows distinct posts", () => {
    const prior = "We shipped a calmer inbox for small teams this week and it is great";
    expect(evaluatePublish(org(), pub({ text: prior + "!", recentTexts: [prior] })).decision).toBe("deny");
    expect(evaluatePublish(org(), pub({ recentTexts: ["Completely different words about gardening tools and soil"] })).decision).toBe("allow");
  });

  it("denies empty, over-length and over-daily-limit posts", () => {
    expect(evaluatePublish(org(), pub({ text: "   " })).decision).toBe("deny");
    expect(evaluatePublish(org(), pub({ text: "a ".repeat(300), maxLength: 280 })).decision).toBe("deny");
    expect(evaluatePublish(org(), pub({ postsToday: 5, dailyLimit: 5 })).decision).toBe("deny");
    expect(evaluatePublish(org(), pub({ postsToday: 4, dailyLimit: 5 })).decision).toBe("allow");
  });

  it("autonomous with unverified numeric claims needs approval", () => {
    const r = evaluatePublish(org(), pub({ unverifiedClaims: ["40%"] }));
    expect(r.decision).toBe("needs_approval");
    expect(r.reasons.join(" ")).toContain("40%");
  });

  it("no API channel or no connector => manual (except safe_test simulates)", () => {
    expect(evaluatePublish(org(), pub({ channelSupportsApi: false })).decision).toBe("manual");
    expect(evaluatePublish(org(), pub({ connectorOperational: false })).decision).toBe("manual");
    expect(evaluatePublish(org({ mode: "safe_test" }), pub({ channelSupportsApi: false })).decision).toBe("simulate");
  });
});

describe("evaluateEmail", () => {
  it("allows a fully compliant autonomous email", () => {
    expect(evaluateEmail(org(), mail()).decision).toBe("allow");
  });
  it("denies without consent, for unsubscribed/disqualified/converted leads", () => {
    expect(evaluateEmail(org(), mail({ consent: false })).decision).toBe("deny");
    for (const leadStatus of ["unsubscribed", "disqualified", "converted"]) {
      expect(evaluateEmail(org(), mail({ leadStatus })).decision).toBe("deny");
    }
  });
  it("denies at contact limit and when contacted too recently", () => {
    expect(evaluateEmail(org(), mail({ contactCount: 3 })).decision).toBe("deny");
    expect(evaluateEmail(org(), mail({ contactCount: 2 })).decision).toBe("allow");
    const now = new Date("2026-06-10T12:00:00Z");
    expect(evaluateEmail(org(), mail({ lastContactedAt: new Date("2026-06-09T12:00:00Z") }), now).decision).toBe("deny");
    expect(evaluateEmail(org(), mail({ lastContactedAt: new Date("2026-06-01T12:00:00Z") }), now).decision).toBe("allow");
  });
  it("denies without an unsubscribe link", () => {
    expect(evaluateEmail(org(), mail({ hasUnsubscribeLink: false })).decision).toBe("deny");
  });
  it("safe_test simulates, assisted asks, manual without connector, stop denies", () => {
    expect(evaluateEmail(org({ mode: "safe_test" }), mail()).decision).toBe("simulate");
    expect(evaluateEmail(org({ mode: "assisted" }), mail()).decision).toBe("needs_approval");
    expect(evaluateEmail(org(), mail({ connectorOperational: false })).decision).toBe("manual");
    expect(evaluateEmail(org({ emergencyStop: true }), mail()).decision).toBe("deny");
    expect(evaluateEmail(org({ mode: "safe_test" }), mail({ consent: false })).decision).toBe("deny");
  });
});

describe("evaluateConsequential", () => {
  it("always needs approval, except when stopped", () => {
    for (const mode of ["manual", "assisted", "autonomous", "safe_test"] as const) {
      expect(evaluateConsequential(org({ mode }), "purchase").decision).toBe("needs_approval");
    }
    expect(evaluateConsequential(org({ paused: true }), "purchase").decision).toBe("deny");
    expect(evaluateConsequential(org({ emergencyStop: true }), "accept_contract").decision).toBe("deny");
  });
});

describe("helpers", () => {
  it("extractNumericClaims finds percentages, money and counts, ignoring URLs and duplicates", () => {
    const found = extractNumericClaims("Save 40% and $1,200 with 500 customers. See https://x.com/a/99% now. 40% again.");
    expect(found).toContain("40%");
    expect(found.some((f) => f.startsWith("$1,200"))).toBe(true);
    expect(found.some((f) => f.startsWith("500 customers"))).toBe(true);
    expect(found.filter((f) => f === "40%")).toHaveLength(1);
    expect(found.some((f) => f.includes("99"))).toBe(false);
    expect(extractNumericClaims("No numbers here at all")).toEqual([]);
  });

  it("similarity: identical = 1, disjoint = 0, partial between, URLs ignored", () => {
    const a = "the quick brown fox jumps over the lazy dog";
    expect(similarity(a, a)).toBe(1);
    expect(similarity(a, "completely unrelated sentence about cooking pasta tonight")).toBe(0);
    const partial = similarity(a, "the quick brown fox jumps over a sleepy cat");
    expect(partial).toBeGreaterThan(0);
    expect(partial).toBeLessThan(1);
    expect(similarity(`${a} https://a.com/1`, `${a} https://b.com/2`)).toBe(1);
    expect(similarity("", a)).toBe(0);
  });

  it("bannedPhrases returns labels and is empty for clean text", () => {
    expect(bannedPhrases("A calm, honest update.")).toEqual([]);
    expect(bannedPhrases("guaranteed and 100% secure").length).toBeGreaterThanOrEqual(2);
  });
});

describe("autonomy levels", () => {
  it("level 1 denies publish and email, but stop/pause reasons still come first", () => {
    const p = evaluatePublish(org({ autonomyLevel: 1 }), pub());
    expect(p.decision).toBe("deny");
    expect(p.reasons[0]).toMatch(/Autonomy level 1/);
    expect(evaluateEmail(org({ autonomyLevel: 1 }), mail()).decision).toBe("deny");
    expect(evaluatePublish(org({ autonomyLevel: 1, emergencyStop: true }), pub()).reasons[0]).toMatch(/Emergency stop/);
  });
  it("level 2 turns allow into needs_approval", () => {
    expect(evaluatePublish(org({ autonomyLevel: 2 }), pub()).decision).toBe("needs_approval");
    expect(evaluateEmail(org({ autonomyLevel: 2 }), mail()).decision).toBe("needs_approval");
    expect(evaluatePublish(org({ autonomyLevel: 2, mode: "safe_test" }), pub()).decision).toBe("simulate");
  });
  it.each([3, 4, 5])("level %i allows an autonomous, clean post", (autonomyLevel) => {
    expect(evaluatePublish(org({ autonomyLevel }), pub()).decision).toBe("allow");
  });
  it("experiments need level 4+ and no stop", () => {
    expect([1, 2, 3, 4, 5].map((l) => canRunExperiments(org({ autonomyLevel: l })))).toEqual([false, false, false, true, true]);
    expect(canRunExperiments(org({ autonomyLevel: 5, paused: true }))).toBe(false);
    expect(canRunExperiments(org({ autonomyLevel: 5, emergencyStop: true }))).toBe(false);
  });
  it("consequential actions need a person at every level", () => {
    for (const autonomyLevel of [1, 2, 3, 4, 5]) {
      for (const t of ["accept_contract", "change_pricing", "disclose_data"]) {
        expect(evaluateConsequential(org({ autonomyLevel }), t).decision).toBe("needs_approval");
      }
    }
  });
  it("labels", () => {
    expect(AUTONOMY_LEVELS).toHaveLength(5);
    expect(autonomyLabel(1)).toBe("Research only");
    expect(autonomyLabel(3)).toBe("Execute within policy");
  });
  it("missing level falls back to Prepare", () => {
    // Defensive fallback for rows/callers without the fields (OrgState requires them).
    expect(evaluatePublish({ mode: "autonomous", paused: false, emergencyStop: false } as never, pub()).decision).toBe("needs_approval");
  });
});

describe("zero-budget mode", () => {
  const zb = org({ zeroBudget: true });
  it("denies a post with a cost", () => {
    const r = evaluatePublish(zb, pub({ channel: "x", estimatedCostMicros: 15_000 }));
    expect(r.decision).toBe("deny");
    expect(r.reasons.join(" ")).toMatch(/Zero-budget mode is on and this post would cost \$0\.015 on x/);
  });
  it("allows a free post and fails closed on unknown cost for X", () => {
    expect(evaluatePublish(zb, pub({ channel: "mastodon", estimatedCostMicros: 0 })).decision).toBe("allow");
    expect(evaluatePublish(zb, pub({ channel: "mastodon" })).decision).toBe("allow");
    expect(evaluatePublish(zb, pub({ channel: "x" })).decision).toBe("deny");
  });
  it("does not block when off, or when only simulating", () => {
    expect(evaluatePublish(org({ zeroBudget: false }), pub({ channel: "x", estimatedCostMicros: 200_000 })).decision).toBe("allow");
    expect(evaluatePublish(org({ zeroBudget: true, mode: "safe_test" }), pub({ channel: "x", estimatedCostMicros: 15_000 })).decision).toBe("simulate");
  });
  it("denies paid promotion and purchases", () => {
    expect(evaluateConsequential(zb, "paid_promotion").decision).toBe("deny");
    expect(evaluateConsequential(zb, "purchase").decision).toBe("deny");
    expect(evaluateConsequential(org({ zeroBudget: false }), "purchase").decision).toBe("needs_approval");
  });
  it("emergency stop still overrides", () => {
    expect(evaluateConsequential(org({ zeroBudget: true, emergencyStop: true }), "purchase").reasons[0]).toMatch(/Emergency stop/);
  });
});
