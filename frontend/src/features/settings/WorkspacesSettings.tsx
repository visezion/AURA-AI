import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { api, errorMessage, tenantPath } from "../../api/client";
import type { Workspace } from "../../api/types";
import { useSubmitKey } from "../../api/useSubmitKey";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Dialog } from "../../components/Dialog";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, EmptyState, ErrorState, Notice, Skeleton, TextField } from "../../components/ui";
import { suggestSlug } from "../products/api";
import { useTenancy } from "../../tenancy/TenancyProvider";

export function WorkspacesSettings() {
  const { active, isAdmin, refresh } = useTenancy();
  const tenantId = active!.tenant_id;
  const qc = useQueryClient();
  const toast = useToast();
  const key = ["workspaces", tenantId];
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => api<Workspace[]>("GET", tenantPath(tenantId, "/workspaces"), { signal }) });
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Workspace | null>(null);
  const [lifecycle, setLifecycle] = useState<Workspace | null>(null);

  const done = () => { void qc.invalidateQueries({ queryKey: key }); void refresh(); };
  const toggle = useMutation({
    mutationFn: (w: Workspace) => api<Workspace>("POST", tenantPath(tenantId, `/workspaces/${w.id}/${w.status === "active" ? "archive" : "restore"}`), { body: { version: w.version } }),
    onSuccess: (_d, w) => { toast.success(w.status === "active" ? "Workspace archived." : "Workspace restored."); setLifecycle(null); done(); },
  });

  return (
    <Card title="Workspaces" actions={isAdmin && <Button variant="primary" onClick={() => setCreating(true)}>New workspace</Button>}>
      <p className="muted">Workspaces separate day-to-day work inside {active!.tenant_name}. Members and data are scoped to your organization.</p>
      {query.isPending ? <Skeleton label="Loading workspaces" /> : query.isError ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : query.data.length === 0 ? <EmptyState title="No workspaces" /> : (
        <div className="table-wrap"><table>
          <caption className="sr-only">Workspaces</caption>
          <thead><tr><th scope="col">Name</th><th scope="col">Slug</th><th scope="col">Status</th>{isAdmin && <th scope="col"><span className="sr-only">Actions</span></th>}</tr></thead>
          <tbody>{query.data.map((w) => (
            <tr key={w.id}>
              <td>{w.name}</td><td><code>{w.slug}</code></td>
              <td><Badge tone={w.status === "active" ? "success" : "neutral"}>{w.status}</Badge></td>
              {isAdmin && <td className="row-actions"><Button onClick={() => setEditing(w)}>Rename</Button><Button onClick={() => setLifecycle(w)}>{w.status === "active" ? "Archive" : "Restore"}</Button></td>}
            </tr>))}
          </tbody></table></div>
      )}
      <CreateWorkspace open={creating} tenantId={tenantId} onClose={() => setCreating(false)} onDone={done} />
      {editing && <RenameWorkspace key={editing.id} workspace={editing} tenantId={tenantId} onClose={() => setEditing(null)} onDone={done} />}
      <ConfirmDialog open={!!lifecycle} title={lifecycle?.status === "active" ? "Archive workspace?" : "Restore workspace?"} confirmLabel={lifecycle?.status === "active" ? "Archive" : "Restore"} danger={lifecycle?.status === "active"} busy={toggle.isPending} error={toggle.error} onConfirm={() => lifecycle && toggle.mutate(lifecycle)} onClose={() => { toggle.reset(); setLifecycle(null); }}>
        {lifecycle?.status === "active" ? `${lifecycle?.name} and its products will become read-only until restored. Nothing is deleted.` : `${lifecycle?.name} will become active again.`}
      </ConfirmDialog>
    </Card>
  );
}

function CreateWorkspace({ open, tenantId, onClose, onDone }: { open: boolean; tenantId: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const key = useSubmitKey();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [touched, setTouched] = useState(false);
  const create = useMutation({
    mutationFn: () => {
      const body = { name: name.trim(), slug };
      return api<Workspace>("POST", tenantPath(tenantId, "/workspaces"), { body, idempotencyKey: key.get(body) });
    },
    onSuccess: () => { key.reset(); toast.success("Workspace created."); setName(""); setSlug(""); setTouched(false); onDone(); onClose(); },
  });
  const submit = (e: FormEvent) => { e.preventDefault(); create.mutate(); };
  return (
    <Dialog open={open} title="New workspace" onClose={() => { create.reset(); onClose(); }}>
      <form className="form" onSubmit={submit}>
        <TextField label="Name" required value={name} onChange={(e) => { setName(e.target.value); if (!touched) setSlug(suggestSlug(e.target.value)); }} />
        <TextField label="Slug" required minLength={2} pattern="[a-z0-9]+(-[a-z0-9]+)*" value={slug} onChange={(e) => { setTouched(true); setSlug(e.target.value); }} hint="Lowercase letters, numbers and hyphens." />
        {create.isError && <Notice tone="danger">{errorMessage(create.error)}</Notice>}
        <div className="dialog-foot inline"><Button onClick={onClose}>Cancel</Button><Button type="submit" variant="primary" busy={create.isPending}>Create workspace</Button></div>
      </form>
    </Dialog>
  );
}

function RenameWorkspace({ workspace, tenantId, onClose, onDone }: { workspace: Workspace; tenantId: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [name, setName] = useState(workspace.name);
  const save = useMutation({
    mutationFn: () => api<Workspace>("PATCH", tenantPath(tenantId, `/workspaces/${workspace.id}`), { body: { name: name.trim(), version: workspace.version } }),
    onSuccess: () => { toast.success("Workspace renamed."); onDone(); onClose(); },
  });
  return (
    <Dialog open title="Rename workspace" onClose={onClose}>
      <form className="form" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <TextField label="Name" required value={name} onChange={(e) => setName(e.target.value)} />
        {save.isError && <Notice tone="danger">{errorMessage(save.error)}</Notice>}
        <div className="dialog-foot inline"><Button onClick={onClose}>Cancel</Button><Button type="submit" variant="primary" busy={save.isPending} disabled={!name.trim()}>Save</Button></div>
      </form>
    </Dialog>
  );
}
