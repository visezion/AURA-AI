import { useState, type FormEvent } from "react";
import { site } from "../config";

export const newsletterEnabled = Boolean(site.apiBase && site.newsletterToken);

export function Newsletter() {
  const [state, setState] = useState<"idle" | "sending" | "done" | "error">("idle");
  const [message, setMessage] = useState("");

  if (!newsletterEnabled) return null;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (data.get("consent") !== "on") {
      setState("error");
      setMessage("Please tick the consent box to subscribe.");
      return;
    }
    setState("sending");
    try {
      const res = await fetch(
        `${site.apiBase}/api/v1/public/forms/${encodeURIComponent(site.newsletterToken)}/subscribe`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: String(data.get("email") ?? "").trim(),
            consent_text_version: site.consentVersion,
          }),
        },
      );
      if (!res.ok) throw new Error(String(res.status));
      setState("done");
      setMessage("Almost done. Check your inbox and click the confirmation link to finish subscribing.");
    } catch {
      setState("error");
      setMessage("We could not subscribe you right now. Check the address and try again later.");
    }
  }

  return (
    <section className="section alt" aria-labelledby="news-h">
      <div className="wrap narrow">
        <h2 id="news-h">Product updates by email</h2>
        <p className="muted">
          We use double opt-in. After you submit, we send one email with a confirmation link, and you are only subscribed once you click it. Every message includes a one-click unsubscribe.
        </p>
        <form className="form" onSubmit={submit} noValidate>
          <div className="field">
            <label htmlFor="news-email">Email address</label>
            <input id="news-email" name="email" type="email" required autoComplete="email" maxLength={254} />
          </div>
          <div className="check">
            <input id="news-consent" name="consent" type="checkbox" />
            <label htmlFor="news-consent">
              I agree to receive product update emails and understand I can unsubscribe at any time. (Consent text version {site.consentVersion}; see the <a href="/legal/privacy">privacy policy</a>.)
            </label>
          </div>
          <button className="btn btn-primary" type="submit" disabled={state === "sending"}>
            {state === "sending" ? "Sending" : "Subscribe"}
          </button>
          <p role="status" aria-live="polite" className={state === "error" ? "field-error" : "hint"}>{message}</p>
        </form>
      </div>
    </section>
  );
}
