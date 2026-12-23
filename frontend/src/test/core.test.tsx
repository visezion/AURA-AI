import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, errorMessage, setCsrfToken, setUnauthorizedHandler } from "../api/client";
import { Dialog } from "../components/Dialog";
import { TagInput } from "../components/TagInput";
import { normalizeStops } from "../features/settings/EmergencySettings";
import { suggestSlug } from "../features/products/api";

function mockFetch(status: number, body: unknown, headers: Record<string, string> = {}) {
  const fn = vi.fn().mockResolvedValue(new Response(status === 204 ? null : JSON.stringify(body), { status, headers }));
  vi.stubGlobal("fetch", fn);
  return fn;
}
afterEach(() => { vi.unstubAllGlobals(); setUnauthorizedHandler(null); setCsrfToken(""); });

describe("api client", () => {
  it("sends CSRF and idempotency headers on mutations only", async () => {
    setCsrfToken("tok");
    const fn = mockFetch(201, { id: "1" });
    await api("POST", "/x", { body: { a: 1 }, idempotencyKey: "key-1" });
    const headers = fn.mock.calls[0][1].headers as Record<string, string>;
    expect(headers["X-CSRF-Token"]).toBe("tok");
    expect(headers["Idempotency-Key"]).toBe("key-1");
    await api("GET", "/x");
    expect((fn.mock.calls[1][1].headers as Record<string, string>)["X-CSRF-Token"]).toBeUndefined();
  });

  it("maps error codes, 429 Retry-After and plan limits to friendly text", async () => {
    mockFetch(403, { detail: { code: "entitlement_exhausted" } });
    const err = await api("GET", "/x").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(errorMessage(err)).toMatch(/plan limit/i);
    mockFetch(429, { detail: { code: "rate_limited" } }, { "Retry-After": "12" });
    expect(errorMessage(await api("GET", "/x").catch((e: unknown) => e))).toContain("12 seconds");
    mockFetch(409, { detail: { code: "version_conflict" } });
    expect((await api("GET", "/x").catch((e: ApiError) => e) as ApiError).code).toBe("version_conflict");
  });

  it("notifies on 401", async () => {
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    mockFetch(401, { detail: { code: "session_required" } });
    await api("GET", "/x").catch(() => undefined);
    expect(handler).toHaveBeenCalled();
  });
});

describe("helpers", () => {
  it("suggests valid slugs", () => {
    expect(suggestSlug("  Crème Brûlée & Co.! ")).toBe("creme-brulee-co");
  });
  it("normalizes emergency stop shapes", () => {
    expect(normalizeStops([{ capability: "ai" }])).toHaveLength(1);
    expect(normalizeStops({ stops: ["jobs"] })[0].capability).toBe("jobs");
    expect(normalizeStops({ active: false })).toEqual([]);
  });
});

describe("Dialog", () => {
  function Harness() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button onClick={() => setOpen(true)}>open</button>
        <Dialog open={open} title="Hello" onClose={() => setOpen(false)}>
          <input aria-label="first" />
          <button>last</button>
        </Dialog>
      </>
    );
  }
  it("traps focus, closes on Escape and restores focus", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByText("open"));
    expect(screen.getByRole("dialog", { name: "Hello" })).toBeInTheDocument();
    expect(screen.getByLabelText("first")).toHaveFocus();
    await user.tab(); await user.tab(); await user.tab();
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("open")).toHaveFocus();
  });
});

describe("TagInput", () => {
  it("adds, de-duplicates and removes tags", async () => {
    const user = userEvent.setup();
    function Harness() {
      const [tags, setTags] = useState<string[]>([]);
      return <TagInput label="Languages" value={tags} onChange={setTags} />;
    }
    render(<Harness />);
    await user.type(screen.getByLabelText("Languages"), "en{Enter}EN,fr{Enter}");
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "Remove en" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
  });
});
