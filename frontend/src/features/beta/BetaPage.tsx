import { Sparkles } from "lucide-react";
import { useState, type FormEvent } from "react";
import { errorMessage } from "../../api/client";
import { Button, Notice, TextArea, TextField } from "../../components/ui";
import { submitBetaApplication, useBetaConsent, type BetaAccepted } from "./betaApi";

/** Public page (no sign-in): a business asks for access to the private beta. */
export function BetaPage() {
  const consent = useBetaConsent();
  const [form, setForm] = useState({ name: "", email: "", company: "", website: "", interest: "" });
  const [agreed, setAgreed] = useState(false);
  const [trap, setTrap] = useState("");
  const [problems, setProblems] = useState<Partial<Record<keyof typeof form | "consent", string>>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<BetaAccepted | null>(null);
  const set = (key: keyof typeof form) => (event: { target: { value: string } }) => setForm((f) => ({ ...f, [key]: event.target.value }));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const found: typeof problems = {};
    if (!form.name.trim()) found.name = "Enter your name.";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim())) found.email = "Enter a valid work email address.";
    if (!form.company.trim()) found.company = "Enter your company.";
    if (!form.website.trim() || !form.website.includes(".")) found.website = "Enter your website, for example example.com.";
    if (!form.interest.trim()) found.interest = "Tell us what you want to market.";
    if (!agreed) found.consent = "You need to agree before we can store your request.";
    setProblems(found);
    if (Object.keys(found).length > 0 || !consent.data) return;
    setBusy(true);
    setError(null);
    try {
      setDone(await submitBetaApplication({ ...form, name: form.name.trim(), email: form.email.trim(), company: form.company.trim(), website: form.website.trim(), interest: form.interest.trim(), consent: true, consent_text_version: consent.data.version, hp: trap }));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="landing" id="main">
      <div className="landing-card left" style={{ width: "min(560px, 100%)" }}>
        <span className="brand-mark"><Sparkles size={22} aria-hidden="true" /></span>
        <h1>Join the AURA AI private beta</h1>
        <p className="lead">AURA AI is an autonomous marketing operating system with human approval and policy guardrails. Tell us about your business and we will review your request.</p>
        {done ? (
          <Notice tone="success">
            <strong>Request received.</strong>{" "}
            {done.confirmation_email
              ? "We sent a confirmation link to your email address. Confirm it so we know the address is yours; your request is reviewed after that."
              : "Email confirmation is not enabled on this deployment, so your request is stored as unconfirmed and will be reviewed by hand."}
          </Notice>
        ) : (
          <form className="form" onSubmit={(e) => void submit(e)} noValidate aria-label="Beta access request">
            <TextField label="Your name" required maxLength={120} autoComplete="name" value={form.name} onChange={set("name")} error={problems.name} />
            <TextField label="Work email" type="email" required maxLength={254} autoComplete="email" value={form.email} onChange={set("email")} error={problems.email} />
            <TextField label="Company" required maxLength={160} autoComplete="organization" value={form.company} onChange={set("company")} error={problems.company} />
            <TextField label="Website" required maxLength={300} autoComplete="url" value={form.website} onChange={set("website")} error={problems.website} hint="For example example.com" />
            <TextArea label="What do you want to market?" required rows={4} maxLength={1500} value={form.interest} onChange={set("interest")} error={problems.interest} />
            <div aria-hidden="true" style={{ position: "absolute", left: "-10000px", width: 1, height: 1, overflow: "hidden" }}>
              <label>Leave this field empty<input type="text" name="hp" tabIndex={-1} autoComplete="off" value={trap} onChange={(e) => setTrap(e.target.value)} /></label>
            </div>
            <div>
              <label style={{ display: "flex", gap: "0.6rem", alignItems: "flex-start" }}>
                <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} aria-describedby="beta-consent-text" disabled={!consent.data} />
                <span id="beta-consent-text" className="small">{consent.data ? consent.data.text : "Loading consent text..."}</span>
              </label>
              {problems.consent && <p className="small" role="alert" style={{ color: "var(--danger, #c0392b)" }}>{problems.consent}</p>}
            </div>
            {consent.isError && <Notice tone="danger">{errorMessage(consent.error)}</Notice>}
            {consent.data && !consent.data.confirmation_email && <Notice tone="info">This deployment cannot send confirmation emails yet. Your request will be stored as unconfirmed and reviewed by hand.</Notice>}
            {error ? <Notice tone="danger">{errorMessage(error)}</Notice> : null}
            <Button variant="primary" type="submit" busy={busy} disabled={!consent.data}>Request beta access</Button>
          </form>
        )}
        <p className="muted small">Already invited? <a href="/">Sign in</a>.</p>
      </div>
    </main>
  );
}
