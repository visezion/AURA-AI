import { describe, expect, it } from "vitest";
import { ApiError, errorMessage } from "../api/client";
import { formatsForChannel, isTerminalRun, runCodeMessage } from "../features/content/logic";
import { isEditableStatus } from "../features/campaigns/api";
import { LANGUAGE_TAG } from "../features/products/api";

describe("backend contract alignment", () => {
  it("only offers channel/format pairs the backend accepts", () => {
    expect(formatsForChannel("mastodon")).toEqual(["post", "thread"]);
    expect(formatsForChannel("bluesky")).toEqual(["post", "thread"]);
    expect(formatsForChannel("email")).toEqual(["newsletter", "post"]);
    expect(formatsForChannel("blog")).toEqual(["article", "post"]);
    expect(formatsForChannel("generic")).toHaveLength(4);
  });
  it("treats every backend agent run end state as terminal", () => {
    for (const s of ["succeeded", "failed", "blocked", "cancelled"]) expect(isTerminalRun(s)).toBe(true);
    for (const s of ["queued", "running"]) expect(isTerminalRun(s)).toBe(false);
  });
  it("maps backend error codes to friendly messages", () => {
    expect(errorMessage(new ApiError(403, "self_approval_denied"))).toMatch(/another reviewer/);
    expect(errorMessage(new ApiError(409, "qa_failed"))).toMatch(/Quality checks failed/);
    expect(errorMessage(new ApiError(409, "version_conflict"))).toMatch(/Reload/);
    expect(errorMessage(new ApiError(403, "entitlement_content_exhausted"))).toMatch(/plan limit/);
    expect(errorMessage(new ApiError(422, "http_422"))).toMatch(/invalid/);
    expect(runCodeMessage("emergency_stop_active")).toMatch(/emergency stop/);
    expect(runCodeMessage(null)).toMatch(/blocked/);
  });
  it("matches backend language tags and editable campaign states", () => {
    expect(LANGUAGE_TAG.test("pt-BR")).toBe(true);
    expect(LANGUAGE_TAG.test("english language")).toBe(false);
    expect(isEditableStatus("paused")).toBe(true);
    expect(isEditableStatus("completed")).toBe(false);
    expect(isEditableStatus("archived")).toBe(false);
  });
});
