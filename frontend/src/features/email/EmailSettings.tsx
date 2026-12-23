import { useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { errorMessage } from "../../api/client";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { CopyBox } from "../../components/CopyButton";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, ErrorState, Notice, SelectField, Skeleton, TextArea, TextField } from "../../components/ui";
import { useScope, useTenancy } from "../../tenancy/TenancyProvider";
import { useEmailSettings, useRotateWebhook, useSaveEmailSettings, useTestSend, type EmailSettings as EmailSettingsData, type SmtpSecurity, type WebhookSecret } from "./api";

export function EmailSettings() {
  const scope = useScope();
  const { isAdmin } = useTenancy();
  const q = useEmailSettings(scope, isAdmin);
  if (!isAdmin) return <Notice tone="info">Only owners and admins can manage email sending settings.</Notice>;
  if (q.isPending) return <Skeleton lines={6} label="Loading email settings" />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} title="Could not load email settings" />;
  const s = q.data;
  return (
    <>
      <Notice tone="info">Email is sent through your own SMTP relay. AURA only mails people who gave consent, adds an unsubscribe link and your postal address to every message, and never sends without a complete sender identity.</Notice>
      <IdentityForm key={s.version ?? 0} settings={s} />
      <TestSend configured={s.configured} />
      <WebhookCard configured={s.webhook_configured} />
    </>
  );
}

function IdentityForm({ settings }: { settings: EmailSettingsData }) {
  const scope = useScope();
  const toast = useToast();
  const save = useSaveEmailSettings(scope);
  const [name, setName] = useState(settings.sender_name ?? "");
  const [email, setEmail] = useState(settings.sender_email ?? "");
  const [replyTo, setReplyTo] = useState(settings.reply_to ?? "");
  const [address, setAddress] = useState(settings.postal_address ?? "");
  const [host, setHost] = useState(settings.smtp?.host ?? "");
  const [port, setPort] = useState(String(settings.smtp?.port ?? 587));
  const [security, setSecurity] = useState<SmtpSecurity>(settings.smtp?.security ?? "starttls");
  const [username, setUsername] = useState(settings.smtp?.username ?? "");
  const [password, setPassword] = useState("");
  const [tracking, setTracking] = useState(settings.tracking_enabled);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => { if (save.isSuccess) setPassword(""); }, [save.isSuccess]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const p = Number(port);
    if (!name.trim() || !email.trim()) return setProblem("Sender name and address are required.");
    if (address.trim().length < 10) return setProblem("Enter your full postal address (at least 10 characters). It is required in every marketing email.");
    if (!host.trim() || !Number.isInteger(p) || p < 1 || p > 65535) return setProblem("Enter the SMTP host and a port from 1 to 65535.");
    setProblem(null);
    save.mutate(
      { sender_name: name.trim(), sender_email: email.trim(), reply_to: replyTo.trim() || null, postal_address: address.trim(), tracking_enabled: tracking, smtp: { host: host.trim(), port: p, security, username: username.trim() || null, ...(password ? { password } : {}) } },
      { onSuccess: () => toast.success("Email settings saved.") },
    );
  };

  return (
    <Card title="Sender identity and SMTP" actions={<Badge tone={settings.configured ? "success" : "warning"}>{settings.configured ? "Configured" : "Not configured"}</Badge>}>
      <form className="form" onSubmit={submit} noValidate>
        <div className="grid-2">
          <TextField label="Sender name" required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
          <TextField label="Sender email" type="email" required maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <TextField label="Reply-to (optional)" type="email" maxLength={254} value={replyTo} onChange={(e) => setReplyTo(e.target.value)} />
        <TextArea label="Postal address" required rows={3} maxLength={500} value={address} onChange={(e) => setAddress(e.target.value)} hint="Shown in the footer of every email, as anti-spam law requires." />
        <h3>SMTP relay</h3>
        <div className="grid-2">
          <TextField label="Host" required maxLength={253} value={host} onChange={(e) => setHost(e.target.value)} placeholder="smtp.example.com" />
          <TextField label="Port" type="number" required min={1} max={65535} value={port} onChange={(e) => setPort(e.target.value)} />
        </div>
        <SelectField label="Connection security" value={security} onChange={(e) => setSecurity(e.target.value as SmtpSecurity)} hint="Unencrypted connections are refused on production deployments.">
          <option value="starttls">STARTTLS (port 587)</option>
          <option value="ssl">SSL/TLS (port 465)</option>
          <option value="none">None (development only)</option>
        </SelectField>
        <div className="grid-2">
          <TextField label="Username (optional)" maxLength={200} value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" />
          <TextField label="Password" type="password" maxLength={500} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password"
            placeholder={settings.smtp?.password_configured ? "Stored. Leave blank to keep." : ""} hint={settings.smtp?.password_configured ? "A password is stored. It is write-only and is never shown again; enter a new one to replace it." : "Write-only: it is stored encrypted and never shown again."} />
        </div>
        <label className="check"><input type="checkbox" checked={tracking} onChange={(e) => setTracking(e.target.checked)} /> Record opens and clicks reported by your provider (off by default, privacy-friendly)</label>
        {problem && <Notice tone="danger">{problem}</Notice>}
        {save.isError && <Notice tone="danger">{errorMessage(save.error)}</Notice>}
        <div><Button variant="primary" type="submit" busy={save.isPending}>Save settings</Button></div>
      </form>
    </Card>
  );
}

function TestSend({ configured }: { configured: boolean }) {
  const scope = useScope();
  const toast = useToast();
  const [to, setTo] = useState("");
  const test = useTestSend(scope);
  return (
    <Card title="Send a test email">
      <form className="form" onSubmit={(e) => { e.preventDefault(); test.mutate(to.trim(), { onSuccess: () => toast.success(`Test email sent to ${to.trim()}.`) }); }}>
        <TextField label="Send to" type="email" required value={to} onChange={(e) => setTo(e.target.value)} disabled={!configured} hint={configured ? "Confirms your SMTP settings work. Test emails are not counted against your quota." : "Save a complete sender identity first."} />
        {test.isError && <Notice tone="danger">{errorMessage(test.error)}</Notice>}
        <div><Button type="submit" busy={test.isPending} disabled={!configured || !to.trim()}>Send test email</Button></div>
      </form>
    </Card>
  );
}

function WebhookCard({ configured }: { configured: boolean }) {
  const scope = useScope();
  const rotate = useRotateWebhook(scope);
  const [confirming, setConfirming] = useState(false);
  const [secret, setSecret] = useState<WebhookSecret | null>(null);
  const full = secret ? `${window.location.origin}${secret.webhook_path}` : "";
  return (
    <Card title="Bounce and complaint webhook">
      <p className="muted">Your email provider can report bounces and complaints to AURA so those addresses are suppressed automatically. Requests must be signed with the signing secret. {configured ? "A webhook is configured." : "No webhook is configured yet."}</p>
      <Button onClick={() => setConfirming(true)}>{configured ? "Rotate webhook and secret" : "Create webhook and secret"}</Button>
      {secret && (
        <div role="status">
          <Notice tone="warning"><strong>Copy these now.</strong> The URL and signing secret are shown only once. Leaving this page discards them; rotate again if you lose them.</Notice>
          <CopyBox label="Webhook URL" value={full} />
          <CopyBox label="Signing secret" value={secret.signing_secret} />
          <p className="small muted">Header: <code>{secret.signature_header}</code></p>
        </div>
      )}
      <ConfirmDialog open={confirming} title={configured ? "Rotate webhook" : "Create webhook"} confirmLabel={configured ? "Rotate" : "Create"} busy={rotate.isPending} error={rotate.error} onClose={() => { setConfirming(false); rotate.reset(); }}
        onConfirm={() => rotate.mutate(undefined, { onSuccess: (r) => { setSecret(r); setConfirming(false); } })}>
        <p>{configured ? "The current webhook URL and secret stop working immediately. Update your provider with the new values." : "A new webhook URL and signing secret will be generated."}</p>
      </ConfirmDialog>
      <p className="small muted">Sending requires this setup to be complete before you can <Link to="/email">schedule email campaigns</Link>.</p>
    </Card>
  );
}
