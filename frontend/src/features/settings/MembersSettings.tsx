import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api, errorMessage, tenantPath } from "../../api/client";
import type { Invitation, InvitationCreated, Member, Workspace } from "../../api/types";
import { useSubmitKey } from "../../api/useSubmitKey";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Dialog } from "../../components/Dialog";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, EmptyState, ErrorState, formatDate, Notice, SelectField, Skeleton, TextField } from "../../components/ui";
import { useTenancy } from "../../tenancy/TenancyProvider";

/** Role names are assumed from the backend contract; the server remains the authority. */
export const ROLES = ["owner", "admin", "operator", "viewer"];

export function MembersSettings() {
  const { active, isAdmin } = useTenancy();
  const tenantId = active!.tenant_id;
  if (!isAdmin) {
    return <Card title="Members and invitations"><Notice tone="info">Only organization owners and admins can manage members. Your role: {active!.membership_role}.</Notice></Card>;
  }
  return (
    <>
      <Members tenantId={tenantId} />
      <Invitations tenantId={tenantId} />
    </>
  );
}

function Members({ tenantId }: { tenantId: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const key = ["members", tenantId];
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => api<Member[]>("GET", tenantPath(tenantId, "/members"), { signal }) });
  const [removing, setRemoving] = useState<Member | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: key });

  const changeRole = useMutation({
    mutationFn: ({ m, role }: { m: Member; role: string }) => api("PATCH", tenantPath(tenantId, `/members/${m.membership_id}`), { body: { role, version: m.version ?? 1 } }),
    onSuccess: () => { toast.success("Role updated."); refresh(); },
    onError: (e) => { toast.error(errorMessage(e)); refresh(); },
  });
  const remove = useMutation({
    mutationFn: (m: Member) => api("DELETE", tenantPath(tenantId, `/members/${m.membership_id}`)),
    onSuccess: () => { toast.success("Member removed."); setRemoving(null); refresh(); },
  });

  return (
    <Card title="Members">
      {query.isPending ? <Skeleton label="Loading members" /> : query.isError ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : query.data.length === 0 ? <EmptyState title="No members" /> : (
        <div className="table-wrap"><table>
          <caption className="sr-only">Members</caption>
          <thead><tr><th scope="col">Person</th><th scope="col">Role</th><th scope="col">Status</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>{query.data.map((m) => (
            <tr key={m.membership_id}>
              <td>{m.display_name || m.email || m.user_id}{m.display_name && m.email ? <div className="muted small">{m.email}</div> : null}</td>
              <td>
                <label className="sr-only" htmlFor={`role-${m.membership_id}`}>Role for {m.display_name || m.email || m.user_id}</label>
                <select id={`role-${m.membership_id}`} value={m.role} disabled={changeRole.isPending} onChange={(e) => changeRole.mutate({ m, role: e.target.value })}>
                  {(ROLES.includes(m.role) ? ROLES : [...ROLES, m.role]).map((r) => <option key={r}>{r}</option>)}
                </select>
              </td>
              <td><Badge tone={m.status === "active" ? "success" : "neutral"}>{m.status}</Badge></td>
              <td className="row-actions"><Button variant="danger" onClick={() => setRemoving(m)}>Remove</Button></td>
            </tr>))}
          </tbody></table></div>
      )}
      <ConfirmDialog open={!!removing} title="Remove member?" confirmLabel="Remove" danger busy={remove.isPending} error={remove.error} onConfirm={() => removing && remove.mutate(removing)} onClose={() => { remove.reset(); setRemoving(null); }}>
        {removing?.display_name || removing?.email || "This person"} will lose access to this organization.
      </ConfirmDialog>
    </Card>
  );
}

function Invitations({ tenantId }: { tenantId: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const key = ["invitations", tenantId];
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => api<Invitation[]>("GET", tenantPath(tenantId, "/invitations"), { signal }) });
  const [inviting, setInviting] = useState(false);
  const [created, setCreated] = useState<InvitationCreated | null>(null);
  const revoke = useMutation({
    mutationFn: (id: string) => api("DELETE", tenantPath(tenantId, `/invitations/${id}`)),
    onSuccess: () => { toast.success("Invitation revoked."); void qc.invalidateQueries({ queryKey: key }); },
    onError: (e) => toast.error(errorMessage(e)),
  });

  return (
    <Card title="Pending invitations" actions={<Button variant="primary" onClick={() => setInviting(true)}>Invite someone</Button>}>
      {query.isPending ? <Skeleton label="Loading invitations" /> : query.isError ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : query.data.length === 0 ? <EmptyState title="No pending invitations">Invite teammates by email. You will get a one-time link to share.</EmptyState> : (
        <div className="table-wrap"><table>
          <caption className="sr-only">Pending invitations</caption>
          <thead><tr><th scope="col">Email</th><th scope="col">Role</th><th scope="col">Expires</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>{query.data.map((i) => (
            <tr key={i.invitation_id}><td>{i.email ?? "-"}</td><td>{i.role ?? "-"}</td><td>{formatDate(i.expires_at)}</td>
              <td className="row-actions"><Button variant="danger" onClick={() => revoke.mutate(i.invitation_id)} disabled={revoke.isPending}>Revoke</Button></td></tr>))}
          </tbody></table></div>
      )}
      <InviteDialog open={inviting} tenantId={tenantId} onClose={() => setInviting(false)} onCreated={(c) => { setInviting(false); setCreated(c); void qc.invalidateQueries({ queryKey: key }); }} />
      <TokenDialog created={created} onClose={() => setCreated(null)} />
    </Card>
  );
}

function InviteDialog({ open, tenantId, onClose, onCreated }: { open: boolean; tenantId: string; onClose: () => void; onCreated: (c: InvitationCreated) => void }) {
  const { choices } = useTenancy();
  const workspaces = useQuery({ queryKey: ["workspaces", tenantId], queryFn: ({ signal }) => api<Workspace[]>("GET", tenantPath(tenantId, "/workspaces"), { signal }), enabled: open });
  const key = useSubmitKey();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("operator");
  const [workspaceId, setWorkspaceId] = useState("");
  const wsId = workspaceId || workspaces.data?.find((w) => w.status === "active")?.id || choices.find((c) => c.tenant_id === tenantId)?.workspace_id || "";
  const create = useMutation({
    mutationFn: () => {
      const body = { email: email.trim(), role, workspace_id: wsId };
      return api<InvitationCreated>("POST", tenantPath(tenantId, "/invitations"), { body, idempotencyKey: key.get(body) });
    },
    onSuccess: (c) => { key.reset(); setEmail(""); onCreated(c); },
  });
  const submit = (e: FormEvent) => { e.preventDefault(); create.mutate(); };
  return (
    <Dialog open={open} title="Invite someone" onClose={() => { create.reset(); onClose(); }}>
      <form className="form" onSubmit={submit}>
        <TextField label="Email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        <SelectField label="Role" value={role} onChange={(e) => setRole(e.target.value)}>{ROLES.map((r) => <option key={r}>{r}</option>)}</SelectField>
        <SelectField label="Workspace" value={wsId} onChange={(e) => setWorkspaceId(e.target.value)}>
          {(workspaces.data ?? []).filter((w) => w.status === "active").map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          {!workspaces.data && wsId && <option value={wsId}>Current workspace</option>}
        </SelectField>
        {create.isError && <Notice tone="danger">{errorMessage(create.error)}</Notice>}
        <div className="dialog-foot inline"><Button onClick={onClose}>Cancel</Button><Button type="submit" variant="primary" busy={create.isPending} disabled={!wsId}>Create invitation</Button></div>
      </form>
    </Dialog>
  );
}

function TokenDialog({ created, onClose }: { created: InvitationCreated | null; onClose: () => void }) {
  const toast = useToast();
  const link = created?.accept_token ? `${window.location.origin}/invite/${encodeURIComponent(created.accept_token)}` : "";
  const copy = async () => {
    try { await navigator.clipboard.writeText(link); toast.success("Invitation link copied."); } catch { toast.error("Could not copy. Select the link and copy it manually."); }
  };
  return (
    <Dialog open={!!created} title="Invitation created" onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
      {created && !created.accept_token ? <Notice tone="danger">This invitation was already created by an earlier attempt, so its link can no longer be shown. Revoke the pending invitation and invite again to get a new link.</Notice> : <><Notice tone="warning">This link is shown only once. Copy it now and send it to the invitee. Anyone with the link can join until it expires ({formatDate(created?.expires_at)}).</Notice>
      <div className="field">
        <label htmlFor="invite-link">Invitation link</label>
        <div className="copy-row"><input id="invite-link" readOnly value={link} onFocus={(e) => e.currentTarget.select()} /><Button onClick={() => void copy()}><Copy size={16} /> Copy</Button></div>
      </div></>}
    </Dialog>
  );
}
