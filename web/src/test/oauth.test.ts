import crypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { authorizeUrl, exchangeCode, newPending, redirectUriFor } = await import("@/server/oauth");

afterEach(() => vi.unstubAllGlobals());

describe("OAuth sign-in", () => {
  it("YouTube reconnect asks Google for offline access with the comment scope", () => {
    const p = newPending("youtube", 38, 1, redirectUriFor("youtube", "https://aura.example.com"));
    const u = new URL(authorizeUrl(p, "cid.apps.googleusercontent.com"));
    expect(u.origin + u.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(u.searchParams.get("redirect_uri")).toBe("https://aura.example.com/api/oauth/youtube/callback");
    expect(u.searchParams.get("scope")).toContain("https://www.googleapis.com/auth/youtube.force-ssl");
    expect(u.searchParams.get("scope")).toContain("https://www.googleapis.com/auth/youtube.upload");
    expect(u.searchParams.get("access_type")).toBe("offline");
    expect(u.searchParams.get("prompt")).toBe("consent");
  });

  it("X: S256 PKCE challenge, offline.access scope, exact redirect", () => {
    const p = newPending("x", 7, 1, redirectUriFor("x", "http://127.0.0.1:3000"));
    const u = new URL(authorizeUrl(p, "cid"));
    expect(u.origin + u.pathname).toBe("https://x.com/i/oauth2/authorize");
    expect(u.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:3000/api/oauth/x/callback");
    expect(u.searchParams.get("scope")).toBe("tweet.read tweet.write users.read offline.access");
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("code_challenge")).toBe(crypto.createHash("sha256").update(p.verifier).digest("base64url"));
    expect(u.searchParams.get("state")).toBe(p.state);
    expect(p.exp).toBeGreaterThan(Date.now());
  });

  it("LinkedIn: no PKCE, member posting scopes", () => {
    const u = new URL(authorizeUrl(newPending("linkedin", 1, 1, "http://localhost:3000/api/oauth/linkedin/callback"), "cid"));
    expect(u.origin + u.pathname).toBe("https://www.linkedin.com/oauth/v2/authorization");
    expect(u.searchParams.get("scope")).toBe("openid profile w_member_social");
    expect(u.searchParams.get("code_challenge")).toBeNull();
  });

  it("X exchanges the code with Basic client auth and the verifier; LinkedIn sends the secret in the body", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ access_token: "AT", refresh_token: "RT", expires_in: 7200 }), { status: 200 }));
    vi.stubGlobal("fetch", f);
    const px = newPending("x", 1, 1, "http://127.0.0.1:3000/api/oauth/x/callback");
    const t = await exchangeCode(px, "CODE", "cid", "sec");
    expect(t).toMatchObject({ accessToken: "AT", refreshToken: "RT" });
    expect(Date.parse(t.expiresAt!)).toBeGreaterThan(Date.now() + 7_000_000);
    let [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.x.com/2/oauth2/token");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from("cid:sec").toString("base64")}`);
    let body = new URLSearchParams(String(init.body));
    expect(body.get("code_verifier")).toBe(px.verifier);
    expect(body.get("client_secret")).toBeNull();

    await exchangeCode(newPending("linkedin", 1, 1, "http://localhost:3000/api/oauth/linkedin/callback"), "CODE", "cid", "sec");
    [url, init] = f.mock.calls[1] as unknown as [string, RequestInit];
    expect(url).toBe("https://www.linkedin.com/oauth/v2/accessToken");
    body = new URLSearchParams(String(init.body));
    expect(body.get("client_secret")).toBe("sec");
    expect(body.get("code_verifier")).toBeNull();
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("a rejected code is a non-retryable error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "invalid_grant", error_description: "bad code" }), { status: 400 })));
    await expect(exchangeCode(newPending("x", 1, 1, "http://127.0.0.1:3000/api/oauth/x/callback"), "BAD", "cid", "sec")).rejects.toThrow(/bad code/);
  });
});
