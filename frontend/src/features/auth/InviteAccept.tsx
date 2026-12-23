import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { api, errorMessage } from "../../api/client";
import type { AcceptedInvitation } from "../../api/types";
import { useAuth } from "../../auth/AuthProvider";
import { Button, Notice } from "../../components/ui";
import { SignIn } from "./SignIn";

/** Rendered outside the tenancy gate so users with no organization can accept. */
export function InviteAccept() {
  const { token = "" } = useParams();
  const { state } = useAuth();
  const qc = useQueryClient();
  const accept = useMutation({
    mutationFn: () => api<AcceptedInvitation>("POST", "/invitations/accept", { body: { token } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["catalog"] }),
  });

  if (state.status === "loading") return <main className="landing" id="main"><p role="status">Loading...</p></main>;
  if (state.status !== "authenticated") return <SignIn message="Sign in to accept your invitation. You will return to this page afterwards." returnTo={`/invite/${encodeURIComponent(token)}`} />;
  return (
    <main className="landing" id="main">
      <div className="landing-card">
        <h1>Accept invitation</h1>
        {accept.isSuccess ? (
          <>
            <Notice tone="success">Invitation accepted. You now have access to the organization.</Notice>
            <Link className="btn btn-primary" to="/">Go to the console</Link>
          </>
        ) : (
          <>
            <p className="muted">You were invited to join an organization on AURA AI as {state.identity.display_name || state.identity.email || "this account"}.</p>
            {accept.isError && <Notice tone="danger">{errorMessage(accept.error)}</Notice>}
            <Button variant="primary" busy={accept.isPending} onClick={() => accept.mutate()}>Accept invitation</Button>
            <Link to="/" className="muted small">Not now</Link>
          </>
        )}
      </div>
    </main>
  );
}
