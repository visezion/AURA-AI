import { describe, expect, it } from "vitest";
import { runContractCheck } from "../../scripts/contract-check.mjs";
import { runTypeCheck } from "../../scripts/type-check.mjs";

describe("frontend/backend API contract (src/api/openapi.json)", () => {
  it("every api() call matches a backend route, query param and inline body field", () => {
    const { problems, count } = runContractCheck();
    expect(count).toBeGreaterThan(100);
    expect(problems).toEqual([]);
  });
  it("frontend request/response types agree with backend schemas", () => {
    expect(runTypeCheck().problems).toEqual([]);
  });
});
