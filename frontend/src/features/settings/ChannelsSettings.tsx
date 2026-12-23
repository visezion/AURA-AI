import { useEffect, useRef, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { errorMessage } from "../../api/client";
import type { ChannelConnection } from "../../api/types";
import { useSubmitKey } from "../../api/useSubmitKey";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, EmptyState, ErrorState, formatDate, Notice, Skeleton, TextField } from "../../components/ui";
import { useScope, useTenancy } from "../../tenancy/TenancyProvider";
import { useChannels, useConnectBluesky, useConnectMastodon, useDisconnectChannel, useProviders } from "../publishing/api";

const STATUS_TONE = { active: "success", needs_reauth: "warning", disabled: "neutral" } as const;
const PROVIDER_LABEL: Record<string, string> = { mastodon: "Mastodon", bluesky: "Bluesky" };
const label = (p: string) => PROVIDER_LABEL[p] ?? p;

export function ChannelsSettings() {
  const scope = useScope();
  const { isAdmin } = useTenancy();
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const channels = useChannels(scope);
  const providers = useProviders();
  const disconnect = useDisconnectChannel(scope);
  const [removing, setRemoving] = useState<ChannelConnection | null>(null);
  const handled = useRef(false);

  useEffect(() => {
    if (handled.current) return;
    const connected = params.get("connected");
    const error = params.get("error");
    if (!connected && !error) return;
    handled.current = true;
    if (connected) toast.success(`${label(connected)} account connected.`);
    else toast.error(`Could not connect the account (${error}). Please try again.`);
    void channels.refetch();
    const next = new URLSearchParams(params);
    next.delete("connected");
    next.delete("error");
    setParams(next, { replace: true });
  }, [params, setParams, toast, channels]);

  const keys = providers.data?.map((p) => p.key);
  const supports = (k: string) => !keys || keys.includes(k);
  const reauth = (channels.data ?? []).filter((c) => c.status === "needs_reauth");

  return (
    <>
      {reauth.length > 0 && (
        <Notice tone="warning">
          {reauth.map((c) => c.display_name || c.account_handle || label(c.provider)).join(", ")} need{reauth.length === 1 ? "s" : ""} to be reconnected before publishing can continue. Connect the account again below.
        </Notice>
      )}
      <Card title="Connected channels">
        <p className="muted">Publishing uses each platform's official sign-in. AURA never asks for your platform password and credentials are not visible to the browser after connecting.</p>
        {channels.isPending ? <Skeleton lines={3} label="Loading channels" /> : channels.isError ? (
          <ErrorState error={channels.error} onRetry={() => void channels.refetch()} title="Could not load channels" />
        ) : channels.data.length === 0 ? (
          <EmptyState title="No channels connected">{isAdmin ? "Connect a Mastodon or Bluesky account below to publish approved content." : "Ask an owner or admin to connect a publishing account."}</EmptyState>
        ) : (
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Connected channels</caption>
              <thead><tr><th>Account</th><th>Platform</th><th>Status</th><th>Connected</th>{isAdmin && <th><span className="sr-only">Actions</span></th>}</tr></thead>
              <tbody>
                {channels.data.map((c) => (
                  <tr key={c.id}>
                    <td><strong>{c.display_name || c.account_handle || "-"}</strong>{c.display_name && c.account_handle && <div className="small muted">{c.account_handle}</div>}</td>
                    <td>{label(c.provider)}</td>
                    <td><Badge tone={STATUS_TONE[c.status] ?? "neutral"}>{c.status === "needs_reauth" ? "needs reconnect" : c.status}</Badge></td>
                    <td>{formatDate(c.created_at)}</td>
                    {isAdmin && <td><div className="row-actions"><Button variant="danger" onClick={() => setRemoving(c)}>Disconnect</Button></div></td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {isAdmin ? (
        <div className="grid-2">
          {supports("mastodon") && <MastodonCard />}
          {supports("bluesky") && <BlueskyCard />}
        </div>
      ) : <Notice tone="info">Only organization owners and admins can connect or disconnect channels.</Notice>}
      <ConfirmDialog open={!!removing} title="Disconnect channel?" confirmLabel="Disconnect" danger busy={disconnect.isPending} error={disconnect.error}
        onConfirm={() => removing && disconnect.mutate(removing.id, { onSuccess: () => { setRemoving(null); toast.success("Channel disconnected."); } })}
        onClose={() => { disconnect.reset(); setRemoving(null); }}>
        Scheduled publications to {removing?.display_name || removing?.account_handle || "this account"} will not be sent. Already published posts stay on the platform.
      </ConfirmDialog>
    </>
  );
}

function MastodonCard() {
  const scope = useScope();
  const connect = useConnectMastodon(scope);
  const [instance, setInstance] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    let url: URL;
    try { url = new URL(instance.trim().includes("://") ? instance.trim() : `https://${instance.trim()}`); } catch { return setError("Enter your instance address, for example mastodon.social."); }
    if (url.protocol !== "https:") return setError("The instance must use https.");
    connect.mutate(url.origin, { onSuccess: (r) => window.location.assign(r.authorize_url) });
  };
  return (
    <Card title="Connect Mastodon">
      <p className="muted">You will be sent to your instance to approve access, then returned here.</p>
      <form className="form" onSubmit={submit}>
        <TextField label="Instance" required placeholder="mastodon.social" inputMode="url" value={instance} onChange={(e) => setInstance(e.target.value)} error={error} />
        {connect.isError && <Notice tone="danger">{errorMessage(connect.error)}</Notice>}
        <div><Button type="submit" variant="primary" busy={connect.isPending || connect.isSuccess} disabled={!instance.trim()}>Continue to Mastodon</Button></div>
      </form>
    </Card>
  );
}

function BlueskyCard() {
  const scope = useScope();
  const toast = useToast();
  const connect = useConnectBluesky(scope);
  const key = useSubmitKey();
  const [handle, setHandle] = useState("");
  const [password, setPassword] = useState("");
  const [service, setService] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const body = { handle: handle.trim().replace(/^@/, ""), app_password: password, service_url: service.trim() || undefined };
    connect.mutate({ body, key: key.get() }, {
      onSuccess: () => { key.reset(); setHandle(""); toast.success("Bluesky account connected."); },
      onSettled: () => setPassword(""),
    });
  };
  return (
    <Card title="Connect Bluesky">
      <p className="muted">
        Bluesky uses an <strong>app password</strong>, not your account password. Create one in{" "}
        <a href="https://bsky.app/settings/app-passwords" target="_blank" rel="noopener noreferrer">Bluesky app password settings</a>, then paste it here once. It is sent securely to the server, stored encrypted there and is never kept in this browser. You can revoke it at any time in Bluesky.
      </p>
      <form className="form" onSubmit={submit} autoComplete="off">
        <TextField label="Handle" required placeholder="you.bsky.social" value={handle} onChange={(e) => setHandle(e.target.value)} />
        <TextField label="App password" type="password" required autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} hint="Format: xxxx-xxxx-xxxx-xxxx" />
        <TextField label="Service URL (optional)" type="url" placeholder="https://bsky.social" value={service} onChange={(e) => setService(e.target.value)} hint="Only for self-hosted PDS servers." />
        {connect.isError && <Notice tone="danger">{errorMessage(connect.error)}</Notice>}
        <div><Button type="submit" variant="primary" busy={connect.isPending} disabled={!handle.trim() || !password}>Connect Bluesky</Button></div>
      </form>
    </Card>
  );
}
