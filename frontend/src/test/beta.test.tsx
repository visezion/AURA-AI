import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setCsrfToken } from "../api/client";
import { ToastProvider } from "../components/Toast";
import { BetaPage } from "../features/beta/BetaPage";
import { FeedbackDialog } from "../features/feedback/FeedbackDialog";

const CONSENT = { version: "beta-2026-12-v1", text: "I agree that AURA AI may store my details.", confirmation_email: false };

type Call = { method: string; url: string; body: Record<string, unknown> | null };
function mockApi(handler: (call: Call) => Response | undefined) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const call = { method: init?.method ?? "GET", url, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null };
    calls.push(call);
    return handler(call) ?? new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } });
  }));
  return calls;
}
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

function wrap(node: React.ReactNode) {
  setCsrfToken("tok");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><ToastProvider>{node}</ToastProvider></QueryClientProvider>);
}
afterEach(() => { vi.unstubAllGlobals(); setCsrfToken(""); });

async function fillBeta(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText(/your name/i), "Ada Tester");
  await user.type(screen.getByLabelText(/work email/i), "ada@example.com");
  await user.type(screen.getByLabelText(/^company/i), "Example Co");
  await user.type(screen.getByLabelText(/^website/i), "example.com");
  await user.type(screen.getByLabelText(/what do you want to market/i), "A developer tool");
}

describe("BetaPage", () => {
  it("requires consent and a valid form before anything is sent", async () => {
    const calls = mockApi((c) => (c.url.endsWith("/public/beta/consent") ? json(CONSENT) : undefined));
    const user = userEvent.setup();
    wrap(<BetaPage />);
    await screen.findByText(CONSENT.text);
    await user.click(screen.getByRole("button", { name: "Request beta access" }));
    expect(await screen.findByText("Enter your name.")).toBeInTheDocument();
    expect(screen.getByText(/agree before we can store/i)).toBeInTheDocument();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
    // an otherwise complete form is still blocked without the consent checkbox
    await fillBeta(user);
    await user.click(screen.getByRole("button", { name: "Request beta access" }));
    expect(screen.getByText(/agree before we can store/i)).toBeInTheDocument();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("submits the versioned consent with an empty honeypot and says honestly that email is not confirmed", async () => {
    const calls = mockApi((c) => {
      if (c.url.endsWith("/public/beta/consent")) return json(CONSENT);
      if (c.url.endsWith("/public/beta") && c.method === "POST") return json({ status: "received", confirmation_email: false }, 202);
      return undefined;
    });
    const user = userEvent.setup();
    wrap(<BetaPage />);
    await screen.findByText(CONSENT.text);
    expect(screen.getByText(/cannot send confirmation emails yet/i)).toBeInTheDocument();
    await fillBeta(user);
    await user.click(screen.getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "Request beta access" }));
    expect(await screen.findByText("Request received.")).toBeInTheDocument();
    expect(screen.getByText(/stored as unconfirmed/i)).toBeInTheDocument();
    const post = calls.find((c) => c.method === "POST");
    expect(post?.body).toMatchObject({ name: "Ada Tester", email: "ada@example.com", company: "Example Co", website: "example.com", consent: true, consent_text_version: "beta-2026-12-v1", hp: "" });
  });

  it("sends the honeypot value if a bot fills it, and shows server errors", async () => {
    const calls = mockApi((c) => {
      if (c.url.endsWith("/public/beta/consent")) return json({ ...CONSENT, confirmation_email: true });
      if (c.method === "POST") return json({ detail: { code: "origin_denied" } }, 403);
      return undefined;
    });
    const user = userEvent.setup();
    const { container } = wrap(<BetaPage />);
    await screen.findByText(CONSENT.text);
    await fillBeta(user);
    await user.click(screen.getByRole("checkbox"));
    const trap = container.querySelector<HTMLInputElement>('input[name="hp"]')!;
    expect(trap.closest("[aria-hidden='true']")).not.toBeNull();
    await user.type(trap, "spam");
    await user.click(screen.getByRole("button", { name: "Request beta access" }));
    await waitFor(() => expect(screen.getByText(/unexpected origin/i)).toBeInTheDocument());
    expect(calls.find((c) => c.method === "POST")?.body?.hp).toBe("spam");
  });
});

describe("FeedbackDialog", () => {
  it("sends a bug report with severity and the current page for the active organization", async () => {
    const calls = mockApi((c) => (c.method === "POST" && c.url.includes("/tenants/t1/feedback") ? json({ id: "f1", type: "bug", status: "new" }, 201) : undefined));
    const onClose = vi.fn();
    const user = userEvent.setup();
    wrap(<FeedbackDialog open tenantId="t1" onClose={onClose} />);
    await user.selectOptions(screen.getByLabelText(/what is this about/i), "bug");
    await user.selectOptions(screen.getByLabelText(/how serious/i), "high");
    await user.type(screen.getByLabelText(/^message/i), "The calendar is blank");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const post = calls.find((c) => c.method === "POST");
    expect(post?.url).toContain("/tenants/t1/feedback");
    expect(post?.body).toEqual({ type: "bug", message: "The calendar is blank", page_url: "/", severity: "high" });
  });

  it("blocks an empty message and surfaces a server rejection", async () => {
    const calls = mockApi((c) => (c.method === "POST" ? json({ detail: { code: "rate_limited" } }, 429) : undefined));
    const user = userEvent.setup();
    wrap(<FeedbackDialog open tenantId="t1" onClose={() => undefined} />);
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText(/write a few words/i)).toBeInTheDocument();
    expect(calls).toHaveLength(0);
    await user.type(screen.getByLabelText(/^message/i), "hello");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText(/too many requests/i)).toBeInTheDocument();
  });
});
