import { useMutation } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { api, errorMessage } from "../../api/client";
import type { WorkspaceChoice } from "../../api/types";
import { useSubmitKey } from "../../api/useSubmitKey";
import { useAuth } from "../../auth/AuthProvider";
import { Button, Notice, TextField } from "../../components/ui";
import { suggestSlug } from "../products/api";
import { useTenancy } from "../../tenancy/TenancyProvider";

export function Onboarding() {
  const { signOut } = useAuth();
  const { refresh, setActive } = useTenancy();
  const key = useSubmitKey();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [touched, setTouched] = useState(false);
  const [workspace, setWorkspace] = useState("Main");

  const create = useMutation({
    mutationFn: () => {
      const body = { name: name.trim(), slug, workspace_name: workspace.trim() };
      return api<WorkspaceChoice>("POST", "/organizations", { body, idempotencyKey: key.get(body) });
    },
    onSuccess: async (choice) => {
      key.reset();
      setActive(choice.tenant_id, choice.workspace_id);
      await refresh();
    },
  });
  const disabled = create.isError && (create.error as { code?: string }).code === "registration_disabled";
  const submit = (e: FormEvent) => { e.preventDefault(); create.mutate(); };

  return (
    <main className="landing" id="main">
      <div className="landing-card left">
        <h1>Create your organization</h1>
        <p className="muted">You are not a member of any organization yet. Create one to start, or ask an admin to invite you and open the invitation link.</p>
        <form className="form" onSubmit={submit}>
          <TextField label="Organization name" required maxLength={160} value={name} onChange={(e) => { setName(e.target.value); if (!touched) setSlug(suggestSlug(e.target.value)); }} />
          <TextField label="Organization slug" required minLength={3} maxLength={80} pattern="[a-z0-9]+(-[a-z0-9]+)*" value={slug} onChange={(e) => { setTouched(true); setSlug(e.target.value); }} hint="Lowercase letters, numbers and hyphens." />
          <TextField label="First workspace name" required maxLength={160} value={workspace} onChange={(e) => setWorkspace(e.target.value)} />
          {create.isError && <Notice tone={disabled ? "warning" : "danger"}>{errorMessage(create.error)}</Notice>}
          <div className="row">
            <Button type="submit" variant="primary" busy={create.isPending} disabled={disabled}>Create organization</Button>
            <Button variant="ghost" onClick={() => void signOut()}>Sign out</Button>
          </div>
        </form>
      </div>
    </main>
  );
}
