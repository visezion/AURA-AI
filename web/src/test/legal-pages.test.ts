import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const page = (name: string) => readFileSync(join(__dirname, "..", "app", "(public)", name, "page.tsx"), "utf8");

// YouTube API Services Developer Policies III.A.2: the terms must bind users to the YouTube Terms of Service, and the
// privacy policy must link the Google Privacy Policy and explain how to revoke access. Google's audit checks these.
describe("public legal pages", () => {
  it("the terms bind users of the YouTube features to the YouTube Terms of Service", () => {
    const terms = page("terms");
    expect(terms).toMatch(/agree to be bound by the/);
    expect(terms).toContain("https://www.youtube.com/t/terms");
  });

  it("the privacy policy links YouTube's terms, Google's privacy policy and the revocation page", () => {
    const privacy = page("privacy");
    for (const url of ["https://www.youtube.com/t/terms", "https://policies.google.com/privacy", "https://myaccount.google.com/permissions", "https://developers.google.com/terms/api-services-user-data-policy"]) {
      expect(privacy).toContain(url);
    }
  });
});

// Meta's crawler obeys robots.txt and rejects a privacy, terms or data deletion URL it may not read (it gets a 403).
describe("robots.txt", () => {
  it("lets crawlers read the About and legal pages and the brand icons, but not the app", async () => {
    const { default: robots } = await import("@/app/robots");
    const { PUBLIC_CRAWLABLE } = await import("@/lib/public-pages");
    const rule = [robots().rules].flat()[0]!;
    const allow = [rule.allow].flat();
    for (const p of ["/about", "/privacy", "/terms", "/data-deletion", "/brand/"]) expect(PUBLIC_CRAWLABLE).toContain(p);
    for (const p of PUBLIC_CRAWLABLE) expect(allow).toContain(p);
    expect([rule.disallow].flat()).toEqual(expect.arrayContaining(["/", "/api/", "/login"]));
  });

  it("is built per request, so the sitemap line uses the server's public address", async () => {
    const mod = await import("@/app/robots");
    expect(mod.dynamic).toBe("force-dynamic");
    const before = process.env.AURA_PUBLIC_URL;
    process.env.AURA_PUBLIC_URL = "https://aura.example.com/";
    try {
      expect(mod.default().sitemap).toBe("https://aura.example.com/sitemap.xml");
    } finally {
      if (before === undefined) delete process.env.AURA_PUBLIC_URL;
      else process.env.AURA_PUBLIC_URL = before;
    }
  });
});
