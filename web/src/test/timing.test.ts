import { describe, expect, it } from "vitest";
import { emailWindow, localParts, localToUtcHour, planSlots, recipientTz } from "@/server/timing";
import { evaluateOutreach, type OutreachFacts } from "@/server/acquisition/evaluate";
import { revisionProblem, type EditorInput } from "@/server/social/editor";

describe("time zones", () => {
  it("converts local peak hours to UTC, including daylight saving", () => {
    expect(localToUtcHour(8, "Africa/Lagos", new Date("2026-12-29T00:00:00Z"))).toBe(7);
    expect(localToUtcHour(8, "America/New_York", new Date("2026-12-29T00:00:00Z"))).toBe(13); // EST, UTC-5
    expect(localToUtcHour(8, "America/New_York", new Date("2026-07-14T00:00:00Z"))).toBe(12); // EDT, UTC-4
    expect(localToUtcHour(9, "Asia/Kolkata", new Date("2026-12-29T00:00:00Z"))).toBe(3); // UTC+5:30 rounds down
  });

  it("reads the local weekday and hour", () => {
    expect(localParts(new Date("2026-12-28T23:30:00Z"), "Asia/Tokyo")).toMatchObject({ weekday: 2, hour: 8 });
  });

  it("finds the recipient's zone from the country, then the product audience", () => {
    expect(recipientTz("de", "west_africa")).toBe("Europe/Berlin");
    expect(recipientTz("", "west_africa")).toBe("Africa/Lagos");
    expect(recipientTz(null, null)).toBe("Europe/London");
  });

  it("plans posts in the audience's zone unless the account measured a better hour", () => {
    const day = new Date("2026-12-29T00:00:00Z");
    expect(planSlots("linkedin", "north_america_east", day, undefined, [8, 12])).toMatchObject({ bestUtc: 13, guideUtc: [13, 15, 17], source: "zone", isWeekend: false, weekend: "skip" });
    expect(planSlots("linkedin", "worldwide", day, undefined, [8, 12])).toMatchObject({ bestUtc: 8, source: "worldwide" });
    expect(planSlots("linkedin", "west_africa", day, { bestHourUtc: 15, hourSource: "measured" }, [])).toMatchObject({ bestUtc: 15, source: "measured" });
    expect(planSlots("linkedin", "west_africa", new Date("2026-12-26T00:00:00Z"), undefined, []).isWeekend).toBe(true);
  });

  it("judges the weekend by the audience's local day when the post goes out (zones east of UTC)", () => {
    // Sydney is UTC+11 in December: 8:00 local is 21:00 UTC on the previous UTC day.
    const at = (utcDay: string) => {
      const day = new Date(`${utcDay}T00:00:00Z`);
      const s = planSlots("linkedin", "australia", day, undefined, []);
      const when = new Date(day.getTime() + s.bestUtc * 3_600_000);
      return { s, local: localParts(when, "Australia/Sydney") };
    };
    const thu = at("2026-12-24"); // Thursday UTC -> Friday 08:00 in Sydney
    expect(thu.s.isWeekend).toBe(false);
    expect(thu.local).toMatchObject({ hour: 8, weekday: 5 });
    expect(at("2026-12-25").s.isWeekend).toBe(true); // Friday UTC -> Saturday in Sydney
    const sun = at("2026-12-27"); // Sunday UTC -> Monday 08:00 in Sydney
    expect(sun.s.isWeekend).toBe(false);
    expect(sun.local).toMatchObject({ hour: 8, weekday: 1 });
  });
});

describe("email timing", () => {
  it("sends outreach only in the recipient's business hours", () => {
    const berlin = "Europe/Berlin";
    expect(emailWindow(berlin, new Date("2026-12-29T09:30:00Z"), "outreach").ok).toBe(true); // Tue 10:30
    expect(emailWindow(berlin, new Date("2026-12-29T12:00:00Z"), "outreach").ok).toBe(false); // Tue 13:00 lunch
    expect(emailWindow(berlin, new Date("2026-12-29T21:00:00Z"), "outreach").ok).toBe(false); // night
    expect(emailWindow(berlin, new Date("2026-12-26T09:30:00Z"), "outreach").ok).toBe(false); // Saturday
    expect(emailWindow(berlin, new Date("2026-12-28T08:00:00Z"), "outreach").ok).toBe(false); // Monday 9:00
    expect(emailWindow(berlin, new Date("2027-01-01T13:00:00Z"), "outreach").ok).toBe(false); // Friday 14:00
  });

  it("sends nurture email in daytime, Saturdays until 14:00, never on Sunday", () => {
    const lagos = "Africa/Lagos";
    expect(emailWindow(lagos, new Date("2026-12-29T15:00:00Z"), "nurture").ok).toBe(true);
    expect(emailWindow(lagos, new Date("2026-12-26T10:00:00Z"), "nurture").ok).toBe(true);
    expect(emailWindow(lagos, new Date("2026-12-27T10:00:00Z"), "nurture").ok).toBe(false);
  });

  it("defers an otherwise sendable outreach email outside business hours", () => {
    const f: OutreachFacts = {
      readinessBlockers: [], suppressed: false, sentLast24h: 0, dailyLimit: 5, step: 1, previousStepSentAt: null, businessReplied: false,
      businessActive: true, country: "FR", blockedCountries: [], recentSends: [], subject: "Outlook to Thunderbird", body: "Hello", hasUnsubscribeLink: true, timeZone: "Europe/Paris",
    };
    expect(evaluateOutreach(f, new Date("2026-12-29T09:30:00Z")).decision).toBe("allow");
    const night = evaluateOutreach(f, new Date("2026-12-29T22:00:00Z"));
    expect(night.decision).toBe("defer");
    expect(night.reasons[0]).toContain("business hours");
  });
});

describe("editor revision rules", () => {
  const base: EditorInput = { organizationId: 1, productId: 1, channel: "bluesky", body: "Moving off Outlook? Check every message. https://x.org", brief: "", audience: "", tone: "", maxLength: 300, link: "https://x.org", verified: "1.0.0", hashtagMax: 2 };
  it("accepts a safe revision", () => expect(revisionProblem(base, "Leaving Outlook? Verify every folder before you switch. https://x.org")).toBeNull());
  it("rejects revisions that drop the link, add figures, run long or add hashtags", () => {
    expect(revisionProblem(base, "Leaving Outlook? Verify every folder.")).toBe("dropped the link");
    expect(revisionProblem(base, "Used by 5,000 customers. https://x.org")).toMatch(/new figures/);
    expect(revisionProblem(base, `${"a".repeat(301)} https://x.org`)).toMatch(/too long/);
    expect(revisionProblem(base, "Hi #a #b #c https://x.org")).toBe("too many hashtags");
  });
});
