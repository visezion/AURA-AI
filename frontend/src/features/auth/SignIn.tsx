import { Sparkles } from "lucide-react";
import { ApiError, errorMessage } from "../../api/client";
import { Button, Notice } from "../../components/ui";

/** Same-origin path to resume after sign-in; the backend re-validates it (invitation links only). */
export function signInHref(returnTo?: string): string {
  return returnTo ? `/api/v1/browser-session/login?return_to=${encodeURIComponent(returnTo)}` : "/api/v1/browser-session/login";
}

export function SignIn({ message, returnTo }: { message?: string; returnTo?: string }) {
  return (
    <main className="landing" id="main">
      <div className="landing-card">
        <span className="brand-mark"><Sparkles size={22} aria-hidden="true" /></span>
        <h1>AURA AI</h1>
        <p className="lead">The autonomous marketing operating system. Plan, review and approve marketing work with human control and policy guardrails.</p>
        {message && <Notice tone="info">{message}</Notice>}
        <a className="btn btn-primary btn-lg" href={signInHref(returnTo)}>Sign in</a>
        <p className="muted small">Sign-in uses your organization&apos;s identity provider. AURA never sees your password.</p>
      </div>
    </main>
  );
}

export function SessionError({ error, onRetry }: { error: ApiError; onRetry: () => void }) {
  return (
    <main className="landing" id="main">
      <div className="landing-card" role="alert">
        <h1>Cannot reach AURA</h1>
        <p>{errorMessage(error)}</p>
        <Button variant="primary" onClick={onRetry}>Try again</Button>
      </div>
    </main>
  );
}
