import { describe, expect, it, vi } from "vitest";

// React `cache` is not active in every server-action context; a passthrough reproduces that (each call is fresh).
vi.mock("react", async (orig) => ({ ...(await orig<typeof import("react")>()), cache: <T,>(fn: T) => fn }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "tok" }) }), headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({ redirect: () => { throw new Error("redirect"); } }));
vi.mock("@/db", () => ({ getDb: async () => ({}) }));
vi.mock("@/server/auth-core", async (orig) => ({
  ...(await orig<typeof import("@/server/auth-core")>()),
  validateSession: async () => {
    await new Promise((r) => setTimeout(r, 5));
    return { user: { id: 1 }, organization: { id: 42 }, role: "owner" };
  },
}));

import { currentTenant, runAsSystem } from "@/db/tenant";
import { requireSession } from "@/server/auth";

describe("requireSession tenant context", () => {
  it("reaches the calling server action after its awaits, without the React cache holder", async () => {
    // Fresh async context, like a new request running a server action.
    const seen = await new Promise<unknown>((resolve) =>
      setImmediate(async () => {
        await requireSession("owner");
        await new Promise((r) => setTimeout(r, 5)); // e.g. await getDb()
        resolve(currentTenant());
      }),
    );
    expect(seen).toBe(42);
  });

  it("does not leak into an unrelated async context", async () => {
    await new Promise<void>((resolve) => setImmediate(async () => (await requireSession(), resolve())));
    const other = await new Promise<unknown>((resolve) => setImmediate(() => resolve(currentTenant())));
    expect(other === null || other === undefined).toBe(true);
    expect(await runAsSystem(async () => currentTenant())).toBe("system");
  });
});
