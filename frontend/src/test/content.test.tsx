import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CounterText } from "../features/content/ContentDetailPage";
import { availableActions, editReturnsToReview, counterFor, diffLines, graphemeCount, localToUtcIso, pollDelay } from "../features/content/logic";
import { safeHttpUrl } from "../features/knowledge/api";
import { monthGrid } from "../features/publishing/calendar";

describe("channel limits", () => {
  it("counts emoji sequences as one grapheme for Bluesky", () => {
    expect(graphemeCount("a\u{1F468}\u200D\u{1F469}\u200D\u{1F467}b")).toBe(3);
    expect(counterFor("bluesky", "x".repeat(301))?.over).toBe(true);
    expect(counterFor("bluesky", "x".repeat(300))?.over).toBe(false);
  });
  it("uses 500 characters for Mastodon and no limit for blog", () => {
    expect(counterFor("mastodon", "x".repeat(501))).toMatchObject({ over: true, max: 500 });
    expect(counterFor("blog", "anything")).toBeNull();
  });
  it("renders the over-limit state", () => {
    render(<CounterText counter={counterFor("bluesky", "x".repeat(305))} />);
    expect(screen.getByText(/305 \/ 300 graphemes - 5 over the limit/)).toBeInTheDocument();
  });
});

describe("status and role actions", () => {
  it("offers review actions only to reviewers on in_review content", () => {
    expect(availableActions("in_review", "operator")).toEqual(expect.arrayContaining(["approve", "reject"]));
    expect(availableActions("in_review", "viewer")).not.toContain("approve");
    expect(availableActions("draft", "operator")).toEqual(expect.arrayContaining(["edit", "submit"]));
  });
  it("allows editing in_review and approved content like the backend, but not submitting", () => {
    expect(availableActions("in_review", "operator")).toContain("edit");
    expect(availableActions("approved", "admin")).toEqual(expect.arrayContaining(["edit", "schedule"]));
    expect(availableActions("approved", "admin")).not.toContain("submit");
    expect(availableActions("scheduled", "admin")).not.toContain("edit");
    expect(editReturnsToReview("approved")).toBe(true);
    expect(editReturnsToReview("draft")).toBe(false);
  });
  it("is read-only for viewers and offers schedule only when approved", () => {
    expect(availableActions("draft", "viewer")).toEqual([]);
    expect(availableActions("approved", "admin")).toContain("schedule");
    expect(availableActions("draft", "admin")).not.toContain("schedule");
    expect(availableActions("archived", "owner")).toEqual([]);
  });
});

describe("helpers", () => {
  it("diffs lines", () => {
    expect(diffLines("a\nb", "a\nc")).toEqual([{ kind: "same", text: "a" }, { kind: "remove", text: "b" }, { kind: "add", text: "c" }]);
  });
  it("converts local datetime to UTC ISO", () => {
    expect(localToUtcIso("2030-01-01T10:00")).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z$/);
    expect(localToUtcIso("")).toBeNull();
  });
  it("backs off polling from 2s to a cap", () => {
    expect(pollDelay(0)).toBe(2000);
    expect(pollDelay(100)).toBe(10_000);
  });
  it("only links http(s) URLs", () => {
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl("https://example.com/a")).toBe("https://example.com/a");
  });
  it("builds whole-week month grids", () => {
    const grid = monthGrid(new Date(2026, 1, 10));
    expect(grid.length % 7).toBe(0);
    expect(grid[0].getDay()).toBe(1);
  });
});
