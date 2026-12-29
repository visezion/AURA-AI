import { describe, expect, it } from "vitest";
import { redirectTo } from "@/server/redirect";

describe("redirectTo", () => {
  it("sends a relative Location, so a proxy's internal address never reaches the browser", () => {
    const r = redirectTo("/settings/connections", 302, { oauth: "ok", message: "TikTok connected as A & B" });
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("/settings/connections?oauth=ok&message=TikTok+connected+as+A+%26+B");
    expect(redirectTo("/login", 303).headers.get("location")).toBe("/login");
  });

  it("refuses addresses off this site", () => {
    expect(() => redirectTo("https://evil.example/")).toThrow();
    expect(() => redirectTo("//evil.example/")).toThrow();
  });
});
