import { Check, Copy, KeyRound } from "lucide-react";
import { useState, type FormEvent } from "react";
import { ApiError, errorMessage } from "../../api/client";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Dialog } from "../../components/Dialog";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, EmptyState, ErrorState, formatDate, Notice, SelectField, Skeleton, TextField } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import {
  accessTokenError, DEFAULT_SCOPES, ROLE_RANK, SCOPES, useAccessTokens, useCreateAccessToken, useRevokeAccessToken,
  type AccessToken, type AccessTokenCreated, type TokenRole, type TokenScope,
} from "./accessTokensApi";

const STATUS_TONE = { active: "success", expired: "warning", revoked: "neutral" } as const;
const ROLES: { value: TokenRole; label: string }[] = [
  { value: "viewer", label: "Viewer (read only)" },
  { value: "operator", label: "Operator (draft and run)" },
  { value: "admin", label: "Admin" },
];

export function AccessTokensSettings() {
  const scope = useScope();
  const toast = useToast();
  const tokens = useAccessTokens(scope);
  const revoke = useRevokeAccessToken(scope);
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<AccessToken | null>(null);
  const [created, setCreated] = useState<AccessTokenCreated | null>(null);

  return (
    <>
      <Card title="Access tokens" actions={<Button variant="primary" onClick={() => setCreating(true)}><KeyRound size={16} /> Create token</Button>}>
        <p className="muted">
          Access tokens let AI agents that you run yourself (Claude Code, Claude Desktop, Codex, OpenClaw) use AURA's tools for <strong>{scope.workspaceName}</strong> over MCP.
          Each tool signs in with its own provider; AURA never asks for or stores those credentials. A token acts as you, never with more than your current role, and
          can only approve or publish if you grant those scopes explicitly.
        </p>
        {tokens.isPending ? <Skeleton lines={3} label="Loading access tokens" /> : tokens.isError ? (
          <ErrorState error={tokens.error} onRetry={() => void tokens.refetch()} title="Could not load access tokens" />
        ) : tokens.data.length === 0 ? (
          <EmptyState title="No access tokens">Create one to connect an external AI agent to this workspace.</EmptyState>
        ) : (
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Access tokens</caption>
              <thead><tr><th>Name</th><th>Role and scopes</th><th>Status</th><th>Expires</th><th>Last used</th><th><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>
                {tokens.data.map((t) => (
                  <tr key={t.id}>
                    <td><strong>{t.name}</strong>{!t.created_by_me && <div className="small muted">Created by another member</div>}</td>
                    <td><Badge>{t.role}</Badge><div className="small muted">{t.scopes.join(", ")}</div></td>
                    <td><Badge tone={STATUS_TONE[t.status]}>{t.status}</Badge></td>
                    <td>{formatDate(t.expires_at)}</td>
                    <td>{t.last_used_at ? <>{formatDate(t.last_used_at)}{t.last_used_ip && <div className="small muted">{t.last_used_ip}</div>}</> : <span className="muted">Never</span>}</td>
                    <td>{t.status === "active" && <div className="row-actions"><Button variant="danger" onClick={() => setRevoking(t)}>Revoke</Button></div>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <CreateDialog open={creating} onClose={() => setCreating(false)} onCreated={(t) => { setCreating(false); setCreated(t); }} />
      <RevealDialog token={created} onClose={() => setCreated(null)} />
      <ConfirmDialog
        open={!!revoking}
        title="Revoke access token"
        confirmLabel="Revoke"
        danger
        busy={revoke.isPending}
        error={revoke.error}
        onClose={() => { revoke.reset(); setRevoking(null); }}
        onConfirm={() => revoking && revoke.mutate(revoking.id, { onSuccess: () => { toast.success("Token revoked."); setRevoking(null); } })}
      >
        <p><strong>{revoking?.name}</strong> stops working immediately. Any agent using it will need a new token.</p>
      </ConfirmDialog>
    </>
  );
}

function CreateDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (t: AccessTokenCreated) => void }) {
  const scope = useScope();
  const create = useCreateAccessToken(scope);
  const myRank = ROLE_RANK[scope.role] ?? 0;
  const roles = ROLES.filter((r) => ROLE_RANK[r.value] <= myRank);
  const [name, setName] = useState("");
  const [role, setRole] = useState<TokenRole>(roles.some((r) => r.value === "operator") ? "operator" : "viewer");
  const [scopes, setScopes] = useState<TokenScope[]>(DEFAULT_SCOPES);
  const [days, setDays] = useState("30");
  const readOnly = role === "viewer";
  const allowed = SCOPES.filter((s) => !readOnly || !s.write);
  const effective = scopes.filter((s) => allowed.some((a) => a.value === s));
  const dayCount = Number(days);
  const valid = name.trim().length > 0 && effective.length > 0 && Number.isInteger(dayCount) && dayCount >= 1 && dayCount <= 365;

  const toggle = (value: TokenScope) => setScopes((cur) => (cur.includes(value) ? cur.filter((s) => s !== value) : [...cur, value]));
  const close = () => { create.reset(); onClose(); };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    create.mutate({ name: name.trim(), role, scopes: effective, expires_in_days: dayCount }, {
      onSuccess: (token) => { setName(""); setScopes(DEFAULT_SCOPES); setDays("30"); onCreated(token); },
    });
  };
  const error = create.error ? accessTokenError(create.error instanceof ApiError ? create.error.code : undefined, errorMessage(create.error)) : null;

  return (
    <Dialog open={open} title="Create access token" onClose={close}>
      <form className="form" onSubmit={submit}>
        <TextField label="Name" required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} hint="For example, Claude Code on my laptop." />
        <SelectField label="Role" value={role} onChange={(e) => setRole(e.target.value as TokenRole)} hint="Never higher than your own role. Owner tokens are not available.">
          {roles.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
        </SelectField>
        <fieldset className="field">
          <legend>Scopes</legend>
          {allowed.map((s) => (
            <label key={s.value} className="check">
              <input type="checkbox" checked={effective.includes(s.value)} onChange={() => toggle(s.value)} />
              <span><strong>{s.label}</strong>{s.sensitive && <> <Badge tone="warning">sensitive</Badge></>}<span className="small muted"> {s.help}</span></span>
            </label>
          ))}
        </fieldset>
        <TextField label="Expires in (days)" type="number" min={1} max={365} required value={days} onChange={(e) => setDays(e.target.value)} hint="1 to 365 days. Default 30." />
        {error && <Notice tone="danger">{error}</Notice>}
        <div className="dialog-foot inline"><Button onClick={close}>Cancel</Button><Button type="submit" variant="primary" disabled={!valid} busy={create.isPending}>Create token</Button></div>
      </form>
    </Dialog>
  );
}

function RevealDialog({ token, onClose }: { token: AccessTokenCreated | null; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!token) return;
    try { await navigator.clipboard.writeText(token.token); setCopied(true); } catch { setCopied(false); }
  };
  return (
    <Dialog open={!!token} title="Copy your access token" onClose={() => { setCopied(false); onClose(); }}>
      <Notice tone="warning">This is the only time the token is shown. Store it in your agent's configuration or a password manager; AURA keeps only a hash.</Notice>
      <p className="small muted">Token for <strong>{token?.name}</strong> (expires {formatDate(token?.expires_at)}).</p>
      <pre className="code-block" aria-label="Access token" tabIndex={0}>{token?.token}</pre>
      <div className="dialog-foot inline">
        <Button onClick={() => void copy()}>{copied ? <><Check size={16} /> Copied</> : <><Copy size={16} /> Copy token</>}</Button>
        <Button variant="primary" onClick={() => { setCopied(false); onClose(); }}>I have saved it</Button>
      </div>
    </Dialog>
  );
}
