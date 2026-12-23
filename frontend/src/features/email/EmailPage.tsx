import { Plus } from "lucide-react";
import { Fragment, useMemo, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { errorMessage } from "../../api/client";
import { useSubmitKey } from "../../api/useSubmitKey";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { CopyBox } from "../../components/CopyButton";
import { Dialog } from "../../components/Dialog";
import { Tabs } from "../../components/Tabs";
import { TagInput } from "../../components/TagInput";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, EmptyState, ErrorState, formatDate, Notice, PageHeader, SelectField, Skeleton, TextArea, TextField } from "../../components/ui";
import { useScope, useTenancy } from "../../tenancy/TenancyProvider";
import { useContentList } from "../content/api";
import { canWriteContent, localToUtcIso } from "../content/logic";
import { useProducts } from "../products/api";
import {
  useCreateImport, useEmailCampaignMutations, useEmailCampaignStats, useEmailCampaigns, useEmailSettings, useFormMutations, useForms, useImports, useListMutations, useLists,
  type EmailCampaign, type EmailCampaignStatus, type EmailList, type Purpose, type SignupForm,
} from "./api";

type TabKey = "campaigns" | "lists" | "forms" | "imports";
const PURPOSES: { value: Purpose; label: string }[] = [{ value: "newsletter", label: "Newsletter" }, { value: "product_updates", label: "Product updates" }];
const CAMPAIGN_TONE: Record<EmailCampaignStatus, "neutral" | "success" | "warning" | "danger" | "info"> = { draft: "neutral", scheduled: "info", sending: "warning", sent: "success", cancelled: "neutral", failed: "danger" };

export function EmailPage() {
  const { isAdmin } = useTenancy();
  const scope = useScope();
  const [tab, setTab] = useState<TabKey>("campaigns");
  const settings = useEmailSettings(scope, isAdmin);
  const tabs: { key: TabKey; label: string }[] = [{ key: "campaigns", label: "Campaigns" }, { key: "lists", label: "Lists" }, { key: "forms", label: "Signup forms" }, { key: "imports", label: "Imports" }];
  return (
    <>
      <PageHeader title="Email" description="Consent-based newsletters. Only people who opted in are emailed, and every message carries an unsubscribe link." />
      {settings.isSuccess && !settings.data.configured && <Notice tone="warning">Sending is not set up yet. Complete the sender identity and SMTP relay in <Link to="/settings/email">Settings, Email</Link> before scheduling a campaign.</Notice>}
      {isAdmin && settings.isError && <Notice tone="warning">Could not check the email settings: {errorMessage(settings.error)}</Notice>}
      <Tabs label="Email sections" idPrefix="email" value={tab} onChange={setTab} tabs={tabs}>
        {tab === "campaigns" && <CampaignsTab senderReady={!isAdmin || settings.data?.configured !== false} />}
        {tab === "lists" && <ListsTab />}
        {tab === "forms" && (isAdmin ? <FormsTab /> : <Notice tone="info">Only owners and admins can manage signup forms.</Notice>)}
        {tab === "imports" && (isAdmin ? <ImportsTab /> : <Notice tone="info">Only owners and admins can import contacts.</Notice>)}
      </Tabs>
    </>
  );
}

/* ------------------------------------------------------------------ lists */
function ListsTab() {
  const scope = useScope();
  const toast = useToast();
  const canWrite = canWriteContent(scope.role);
  const lists = useLists(scope);
  const m = useListMutations(scope);
  const [editing, setEditing] = useState<EmailList | "new" | null>(null);
  const [deleting, setDeleting] = useState<EmailList | null>(null);
  return (
    <Card title="Lists" actions={canWrite ? <Button variant="primary" onClick={() => setEditing("new")}><Plus size={16} aria-hidden="true" /> New list</Button> : undefined}>
      {lists.isPending ? <Skeleton lines={3} label="Loading lists" /> : lists.isError ? <ErrorState error={lists.error} onRetry={() => void lists.refetch()} title="Could not load lists" /> : lists.data.length === 0 ? (
        <EmptyState title="No lists yet" action={canWrite ? <Button variant="primary" onClick={() => setEditing("new")}>Create a list</Button> : undefined}>A list groups the people you may email for one purpose. Create one, then add a signup form or an attested import to fill it.</EmptyState>
      ) : (
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Email lists</caption>
            <thead><tr><th>Name</th><th>Purpose</th><th className="num">Members</th><th>Created</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {lists.data.map((l) => (
                <tr key={l.id}>
                  <td><strong>{l.name}</strong>{l.description && <div className="small muted">{l.description}</div>}</td>
                  <td>{l.purpose.replace(/_/g, " ")}</td>
                  <td className="num">{l.member_count}</td>
                  <td>{formatDate(l.created_at)}</td>
                  <td>{canWrite && <div className="row-actions"><Button onClick={() => setEditing(l)} aria-label={`Edit ${l.name}`}>Edit</Button><Button variant="danger" onClick={() => setDeleting(l)} aria-label={`Delete ${l.name}`}>Delete</Button></div>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editing && <ListDialog list={editing === "new" ? undefined : editing} onClose={() => setEditing(null)} />}
      {deleting && (
        <ConfirmDialog open title="Delete list" confirmLabel="Delete list" danger busy={m.remove.isPending} error={m.remove.error} onClose={() => { setDeleting(null); m.remove.reset(); }}
          onConfirm={() => m.remove.mutate(deleting.id, { onSuccess: () => { toast.success("List deleted."); setDeleting(null); } })}>
          <p>Delete <strong>{deleting.name}</strong>? Contacts stay in your database; they are only removed from this list. Signup forms and campaigns that use it may stop working.</p>
        </ConfirmDialog>
      )}
    </Card>
  );
}

function ListDialog({ list, onClose }: { list?: EmailList; onClose: () => void }) {
  const scope = useScope();
  const key = useSubmitKey();
  const m = useListMutations(scope);
  const [name, setName] = useState(list?.name ?? "");
  const [description, setDescription] = useState(list?.description ?? "");
  const [purpose, setPurpose] = useState<Purpose>(list?.purpose ?? "newsletter");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    if (list) m.update.mutate({ id: list.id, body: { name: name.trim(), description: description.trim() || null } }, { onSuccess: onClose });
    else m.create.mutate({ body: { name: name.trim(), description: description.trim() || undefined, purpose }, key: key.get() }, { onSuccess: () => { key.reset(); onClose(); } });
  };
  const err = m.create.error ?? m.update.error;
  return (
    <Dialog open title={list ? "Edit list" : "New list"} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" form="list-form" busy={m.create.isPending || m.update.isPending}>Save</Button></>}>
      <form id="list-form" className="form" onSubmit={submit}>
        <TextField label="Name" required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
        <TextArea label="Description (optional)" rows={2} maxLength={500} value={description} onChange={(e) => setDescription(e.target.value)} />
        <SelectField label="Purpose" value={purpose} onChange={(e) => setPurpose(e.target.value as Purpose)} disabled={!!list} hint="Consent is recorded per purpose and cannot be changed later.">
          {PURPOSES.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
        </SelectField>
        {err ? <Notice tone="danger">{errorMessage(err)}</Notice> : null}
      </form>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ forms */
function snippetFor(form: SignupForm, origin: string) {
  const url = `${origin}${form.subscribe_path}`;
  const consent = form.consent_texts[form.current_consent_version] ?? "";
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<form id="aura-signup">
  <label>Email <input type="email" name="email" required></label>
  <label><input type="checkbox" name="consent" required> ${esc(consent)}</label>
  <button type="submit">Subscribe</button>
  <p id="aura-signup-status" role="status"></p>
</form>
<script>
document.getElementById("aura-signup").addEventListener("submit", function (event) {
  event.preventDefault();
  var status = document.getElementById("aura-signup-status");
  fetch(${JSON.stringify(url)}, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: this.email.value, consent_text_version: ${JSON.stringify(form.current_consent_version)} })
  }).then(function (r) {
    status.textContent = r.ok ? "Check your inbox to confirm your subscription." : "Something went wrong. Please try again.";
  });
});
</script>`;
}

function FormsTab() {
  const scope = useScope();
  const toast = useToast();
  const forms = useForms(scope);
  const lists = useLists(scope);
  const m = useFormMutations(scope);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<SignupForm | null>(null);
  const [revealed, setRevealed] = useState<SignupForm | null>(null);
  const [rotating, setRotating] = useState<SignupForm | null>(null);
  const [disabling, setDisabling] = useState<SignupForm | null>(null);
  const listName = useMemo(() => new Map((lists.data ?? []).map((l) => [l.id, l.name])), [lists.data]);
  return (
    <Card title="Signup forms" actions={<Button variant="primary" onClick={() => setCreating(true)} disabled={!lists.data?.length}><Plus size={16} aria-hidden="true" /> New form</Button>}>
      <p className="muted">Embed a form on your website. Every signup needs a confirmation click (double opt-in) and records the exact consent text version shown to the person.</p>
      {lists.isSuccess && lists.data.length === 0 && <Notice tone="info">Create a list first, then add a form for it.</Notice>}
      {forms.isPending ? <Skeleton lines={3} label="Loading forms" /> : forms.isError ? <ErrorState error={forms.error} onRetry={() => void forms.refetch()} title="Could not load forms" /> : forms.data.length === 0 ? (
        <EmptyState title="No signup forms yet">Create a form to get an embed snippet. The form token is shown only once, when you create or rotate it.</EmptyState>
      ) : (
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Signup forms</caption>
            <thead><tr><th>Form</th><th>List</th><th>Token</th><th>Consent version</th><th>Allowed origins</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {forms.data.map((f) => (
                <tr key={f.id}>
                  <td><strong>{f.name}</strong></td>
                  <td>{listName.get(f.list_id) ?? "-"}</td>
                  <td><code>{f.token_prefix}...</code></td>
                  <td>{f.current_consent_version}</td>
                  <td>{f.allowed_origins.length ? f.allowed_origins.join(", ") : <span className="muted">any</span>}</td>
                  <td><Badge tone={f.status === "active" ? "success" : "neutral"}>{f.status}</Badge></td>
                  <td>
                    <div className="row-actions">
                      <Button onClick={() => setEditing(f)} aria-label={`Edit ${f.name}`}>Edit</Button>
                      <Button onClick={() => setRotating(f)} aria-label={`Rotate token for ${f.name}`}>Rotate token</Button>
                      {f.status === "active" ? <Button variant="danger" onClick={() => setDisabling(f)} aria-label={`Disable ${f.name}`}>Disable</Button>
                        : <Button onClick={() => m.update.mutate({ id: f.id, body: { status: "active" } }, { onSuccess: () => toast.success("Form re-enabled.") })} aria-label={`Enable ${f.name}`}>Enable</Button>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {creating && lists.data && <FormDialog lists={lists.data} onClose={() => setCreating(false)} onCreated={(f) => { setCreating(false); setRevealed(f); }} />}
      {editing && lists.data && <FormDialog lists={lists.data} form={editing} onClose={() => setEditing(null)} />}
      {revealed && (
        <Dialog open title="Embed your signup form" onClose={() => setRevealed(null)} footer={<Button variant="primary" onClick={() => setRevealed(null)}>I have copied the token</Button>}>
          <Notice tone="warning"><strong>Copy this now.</strong> The form token is shown only once. If you lose it, rotate the token.</Notice>
          {revealed.token && <CopyBox label="Form token" value={revealed.token} />}
          <CopyBox label="Embed snippet" value={snippetFor(revealed, window.location.origin)} multiline />
          <p className="small muted">The page that hosts the form must be allowed by the API&apos;s cross-origin (CORS) settings, or the form can post through your own server. Allowed origins on the form add a second check.</p>
        </Dialog>
      )}
      {rotating && (
        <ConfirmDialog open title="Rotate form token" confirmLabel="Rotate token" busy={m.rotate.isPending} error={m.rotate.error} onClose={() => { setRotating(null); m.rotate.reset(); }}
          onConfirm={() => m.rotate.mutate(rotating.id, { onSuccess: (f) => { setRotating(null); setRevealed(f); } })}>
          <p>The current embed stops working immediately. You will get a new token and snippet to paste into your site.</p>
        </ConfirmDialog>
      )}
      {disabling && (
        <ConfirmDialog open title="Disable form" confirmLabel="Disable form" danger busy={m.update.isPending} error={m.update.error} onClose={() => { setDisabling(null); m.update.reset(); }}
          onConfirm={() => m.update.mutate({ id: disabling.id, body: { status: "disabled" } }, { onSuccess: () => { toast.success("Form disabled."); setDisabling(null); } })}>
          <p>Visitors can no longer subscribe through <strong>{disabling.name}</strong>. Existing contacts are unaffected.</p>
        </ConfirmDialog>
      )}
    </Card>
  );
}

function FormDialog({ lists, form, onClose, onCreated }: { lists: EmailList[]; form?: SignupForm; onClose: () => void; onCreated?: (form: SignupForm) => void }) {
  const scope = useScope();
  const key = useSubmitKey();
  const m = useFormMutations(scope);
  const products = useProducts(scope, "active");
  const productList = products.data?.pages.flatMap((p) => p.items) ?? [];
  const [name, setName] = useState(form?.name ?? "");
  const [listId, setListId] = useState(form?.list_id ?? lists[0]?.id ?? "");
  const [productId, setProductId] = useState(form?.product_id ?? "");
  const [consent, setConsent] = useState("I agree to receive emails from this organization and can unsubscribe at any time.");
  const [origins, setOrigins] = useState<string[]>(form?.allowed_origins ?? []);
  const [newVersion, setNewVersion] = useState("");
  const [newText, setNewText] = useState("");
  const [current, setCurrent] = useState(form?.current_consent_version ?? "v1");
  const [problem, setProblem] = useState<string | null>(null);
  const list = lists.find((l) => l.id === listId);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return setProblem("Enter a form name.");
    setProblem(null);
    if (form) {
      const body: Parameters<typeof m.update.mutate>[0]["body"] = { name: name.trim(), allowed_origins: origins };
      if (newVersion.trim() || newText.trim()) {
        if (!newVersion.trim() || !newText.trim()) return setProblem("Provide both a version name and the consent text, or neither.");
        if (form.consent_texts[newVersion.trim()]) return setProblem("That version already exists. Consent versions cannot be changed, so choose a new name.");
        body.consent_texts = { [newVersion.trim()]: newText.trim() };
        body.current_consent_version = newVersion.trim();
      } else if (current !== form.current_consent_version) body.current_consent_version = current;
      m.update.mutate({ id: form.id, body }, { onSuccess: onClose });
    } else {
      if (!listId) return setProblem("Choose a list.");
      if (!consent.trim()) return setProblem("Enter the consent text people will agree to.");
      m.create.mutate({ body: { name: name.trim(), list_id: listId, product_id: productId || undefined, purpose: list?.purpose ?? "newsletter", consent_texts: { v1: consent.trim() }, current_consent_version: "v1", allowed_origins: origins }, key: key.get() },
        { onSuccess: (f) => { key.reset(); onCreated?.(f); } });
    }
  };
  const err = m.create.error ?? m.update.error;
  return (
    <Dialog open title={form ? "Edit signup form" : "New signup form"} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" form="signup-form" busy={m.create.isPending || m.update.isPending}>{form ? "Save" : "Create form"}</Button></>}>
      <form id="signup-form" className="form" onSubmit={submit} noValidate>
        <TextField label="Form name" required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
        {!form && (
          <>
            <SelectField label="List" value={listId} onChange={(e) => setListId(e.target.value)} hint={list ? `Consent purpose: ${list.purpose.replace(/_/g, " ")}` : undefined}>
              {lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </SelectField>
            <SelectField label="Product (optional)" value={productId} onChange={(e) => setProductId(e.target.value)}>
              <option value="">None</option>
              {productList.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </SelectField>
            <TextArea label="Consent text (version v1)" required rows={3} maxLength={2000} value={consent} onChange={(e) => setConsent(e.target.value)} hint="Shown next to the checkbox. The exact text and version are stored as evidence of consent." />
          </>
        )}
        {form && (
          <>
            <fieldset className="field">
              <legend>Consent text versions</legend>
              <p className="hint">Versions are immutable because stored consents refer to them. Add a new version to change the wording.</p>
              <ul className="plain">{Object.entries(form.consent_texts).map(([v, t]) => <li key={v}><strong>{v}</strong>: {t}</li>)}</ul>
              <SelectField label="Current version" value={current} onChange={(e) => setCurrent(e.target.value)} disabled={!!newVersion.trim()}>
                {Object.keys(form.consent_texts).map((v) => <option key={v}>{v}</option>)}
              </SelectField>
              <TextField label="New version name (optional)" maxLength={40} value={newVersion} onChange={(e) => setNewVersion(e.target.value)} placeholder="v2" />
              <TextArea label="New version consent text" rows={3} maxLength={2000} value={newText} onChange={(e) => setNewText(e.target.value)} />
            </fieldset>
          </>
        )}
        <TagInput label="Allowed origins" value={origins} onChange={setOrigins} placeholder="https://www.example.com" hint="Web origins allowed to submit this form. Leave empty to allow any origin." />
        {problem && <Notice tone="danger">{problem}</Notice>}
        {err ? <Notice tone="danger">{errorMessage(err)}</Notice> : null}
      </form>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ imports */
const ATTEST_HINT = "I confirm that every person in this file gave me permission to email them for this purpose, that I can show when and how they agreed, and that this list was not bought or scraped.";

function ImportsTab() {
  const scope = useScope();
  const toast = useToast();
  const key = useSubmitKey();
  const imports = useImports(scope);
  const lists = useLists(scope);
  const create = useCreateImport(scope);
  const [listId, setListId] = useState("");
  const [purposeChoice, setPurposeChoice] = useState<Purpose | null>(null);
  const [csv, setCsv] = useState("");
  const [attested, setAttested] = useState(false);
  const [text, setText] = useState("");
  const [doi, setDoi] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);
  const listName = useMemo(() => new Map((lists.data ?? []).map((l) => [l.id, l.name])), [lists.data]);
  const selected = listId || lists.data?.[0]?.id || "";
  const purpose: Purpose = purposeChoice ?? lists.data?.find((l) => l.id === selected)?.purpose ?? "newsletter";
  const setPurpose = (p: Purpose) => setPurposeChoice(p);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!selected) return setProblem("Choose a list.");
    if (csv.trim().length < 3) return setProblem("Paste CSV data with a header row that includes an email column (and optionally name).");
    if (!attested) return setProblem("You must tick the attestation to import contacts.");
    if (text.trim().length < 40) return setProblem("Describe in your own words (at least 40 characters) how these contacts gave consent.");
    setProblem(null);
    create.mutate({ body: { list_id: selected, purpose, csv_text: csv, attested, attestation_text: text.trim(), require_double_opt_in: doi }, key: key.get() },
      { onSuccess: (r) => { key.reset(); setCsv(""); setAttested(false); setText(""); toast.success(`Imported ${r.imported} of ${r.total} rows.`); } });
  };

  return (
    <>
      <Card title="Import contacts">
        <Notice tone="warning">Only import people who agreed to hear from you. Purchased, rented or scraped lists are not allowed. Anyone who previously unsubscribed, bounced or complained is skipped automatically.</Notice>
        {lists.isSuccess && lists.data.length === 0 ? <EmptyState title="Create a list first">Imported contacts are added to a list. Create one in the Lists tab.</EmptyState> : (
          <form className="form" onSubmit={submit} noValidate>
            <div className="grid-2">
              <SelectField label="Add to list" value={selected} onChange={(e) => setListId(e.target.value)}>{(lists.data ?? []).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</SelectField>
              <SelectField label="Purpose" value={purpose} onChange={(e) => setPurpose(e.target.value as Purpose)}>{PURPOSES.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}</SelectField>
            </div>
            <TextArea label="CSV data" rows={8} value={csv} onChange={(e) => setCsv(e.target.value)} placeholder={"email,name\nada@example.com,Ada Lovelace"} hint="Paste the file contents. The first row must be a header with an email column; name is optional." style={{ fontFamily: "monospace" }} />
            <label className="check"><input type="checkbox" checked={doi} onChange={(e) => setDoi(e.target.checked)} /> Ask each person to confirm by email first (double opt-in, recommended)</label>
            {!doi && <Notice tone="warning">Without double opt-in these contacts are treated as having already consented, based only on your attestation below. You are responsible for being able to prove it.</Notice>}
            <label className="check"><input type="checkbox" checked={attested} onChange={(e) => setAttested(e.target.checked)} /> <span><strong>I attest</strong> that {ATTEST_HINT.replace(/^I confirm that /, "")}</span></label>
            <TextArea label="How did these people consent?" rows={3} maxLength={2000} value={text} onChange={(e) => setText(e.target.value)} hint="At least 40 characters. Stored with the import as evidence, for example: Customers who ticked the newsletter box at checkout between 2024 and 2026." />
            {problem && <Notice tone="danger">{problem}</Notice>}
            {create.isError && <Notice tone="danger">{errorMessage(create.error)}</Notice>}
            <div><Button variant="primary" type="submit" busy={create.isPending}>Import contacts</Button></div>
          </form>
        )}
      </Card>
      <Card title="Past imports">
        {imports.isPending ? <Skeleton lines={2} label="Loading imports" /> : imports.isError ? <ErrorState error={imports.error} onRetry={() => void imports.refetch()} title="Could not load imports" /> : imports.data.length === 0 ? <p className="muted">No imports yet.</p> : (
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Past imports</caption>
              <thead><tr><th>When</th><th>List</th><th>Mode</th><th className="num">Rows</th><th className="num">Imported</th><th className="num">Duplicates</th><th className="num">Invalid</th><th className="num">Suppressed</th></tr></thead>
              <tbody>{imports.data.map((i) => <tr key={i.id}><td>{formatDate(i.created_at)}</td><td>{listName.get(i.list_id) ?? "-"}</td><td>{i.require_double_opt_in ? "Double opt-in" : "Attested"}</td><td className="num">{i.total}</td><td className="num">{i.imported}</td><td className="num">{i.duplicates}</td><td className="num">{i.invalid}</td><td className="num">{i.suppressed}</td></tr>)}</tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}

/* ------------------------------------------------------------------ campaigns */
function CampaignsTab({ senderReady }: { senderReady: boolean }) {
  const scope = useScope();
  const toast = useToast();
  const canWrite = canWriteContent(scope.role);
  const [status, setStatus] = useState("");
  const list = useEmailCampaigns(scope, status);
  const lists = useLists(scope);
  const m = useEmailCampaignMutations(scope);
  const [creating, setCreating] = useState(false);
  const [scheduling, setScheduling] = useState<EmailCampaign | null>(null);
  const [cancelling, setCancelling] = useState<EmailCampaign | null>(null);
  const [deleting, setDeleting] = useState<EmailCampaign | null>(null);
  const [stats, setStats] = useState<EmailCampaign | null>(null);
  const listName = useMemo(() => new Map((lists.data ?? []).map((l) => [l.id, l.name])), [lists.data]);

  return (
    <Card title="Email campaigns" actions={canWrite ? <Button variant="primary" onClick={() => setCreating(true)} disabled={!lists.data?.length}><Plus size={16} aria-hidden="true" /> New email campaign</Button> : undefined}>
      <div className="filters">
        <SelectField label="Status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All statuses</option>
          {(["draft", "scheduled", "sending", "sent", "cancelled", "failed"] as const).map((s) => <option key={s} value={s}>{s}</option>)}
        </SelectField>
      </div>
      {lists.isSuccess && lists.data.length === 0 && <Notice tone="info">Create a list in the Lists tab before writing a campaign.</Notice>}
      {list.data && list.data.items.length >= 100 && <Notice tone="info">Showing the 100 most recent campaigns. Use the status filter to narrow the list.</Notice>}
      {list.isPending ? <Skeleton lines={4} label="Loading email campaigns" /> : list.isError ? <ErrorState error={list.error} onRetry={() => void list.refetch()} title="Could not load email campaigns" /> : list.data.items.length === 0 ? (
        <EmptyState title="No email campaigns">Write a campaign from an approved newsletter in Content Studio, or type a plain-text body. Nothing is sent until you schedule it.</EmptyState>
      ) : (
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Email campaigns</caption>
            <thead><tr><th>Campaign</th><th>List</th><th>Status</th><th>Send time</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {list.data.items.map((c) => (
                <tr key={c.id}>
                  <td><strong>{c.name}</strong><div className="small muted">{c.subject}</div></td>
                  <td>{listName.get(c.list_id) ?? "-"}</td>
                  <td><Badge tone={CAMPAIGN_TONE[c.status]}>{c.status}</Badge>{c.last_error_code && <div className="small muted">{c.last_error_code.replace(/_/g, " ")}</div>}</td>
                  <td>{c.status === "sent" ? formatDate(c.finished_at) : formatDate(c.scheduled_at)}</td>
                  <td>
                    <div className="row-actions">
                      {c.status !== "draft" && <Button onClick={() => setStats(c)} aria-label={`Stats for ${c.name}`}>Stats</Button>}
                      {canWrite && c.status === "draft" && <Button variant="primary" onClick={() => setScheduling(c)} aria-label={`Schedule ${c.name}`}>Schedule</Button>}
                      {canWrite && (c.status === "scheduled" || c.status === "sending") && <Button onClick={() => setCancelling(c)} aria-label={`Cancel ${c.name}`}>Cancel</Button>}
                      {canWrite && (c.status === "draft" || c.status === "cancelled") && <Button variant="danger" onClick={() => setDeleting(c)} aria-label={`Delete ${c.name}`}>Delete</Button>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {creating && lists.data && <CampaignDialog lists={lists.data} onClose={() => setCreating(false)} />}
      {scheduling && <ScheduleDialog campaign={scheduling} senderReady={senderReady} busy={m.schedule.isPending} error={m.schedule.error} onClose={() => { setScheduling(null); m.schedule.reset(); }}
        onSubmit={(iso) => m.schedule.mutate({ c: scheduling, scheduled_at: iso }, { onSuccess: () => { toast.success(iso ? "Campaign scheduled." : "Campaign is sending."); setScheduling(null); } })} />}
      {cancelling && (
        <ConfirmDialog open title="Cancel campaign" confirmLabel="Cancel campaign" danger busy={m.cancel.isPending} error={m.cancel.error} onClose={() => { setCancelling(null); m.cancel.reset(); }}
          onConfirm={() => m.cancel.mutate(cancelling.id, { onSuccess: () => { toast.success("Campaign cancelled."); setCancelling(null); } })}>
          <p>Cancel <strong>{cancelling.name}</strong>? Messages not yet sent will not be sent. Messages already delivered cannot be recalled.</p>
        </ConfirmDialog>
      )}
      {deleting && (
        <ConfirmDialog open title="Delete draft" confirmLabel="Delete" danger busy={m.remove.isPending} error={m.remove.error} onClose={() => { setDeleting(null); m.remove.reset(); }}
          onConfirm={() => m.remove.mutate(deleting.id, { onSuccess: () => { toast.success("Draft deleted."); setDeleting(null); } })}>
          <p>Delete the draft <strong>{deleting.name}</strong>?</p>
        </ConfirmDialog>
      )}
      {stats && <StatsDialog campaign={stats} onClose={() => setStats(null)} />}
    </Card>
  );
}

function CampaignDialog({ lists, onClose }: { lists: EmailList[]; onClose: () => void }) {
  const scope = useScope();
  const key = useSubmitKey();
  const m = useEmailCampaignMutations(scope);
  const approved = useContentList(scope, { product_id: "", status: "approved", channel: "" });
  const newsletters = (approved.data?.pages.flatMap((p) => p.items) ?? []).filter((c) => c.format === "newsletter");
  const [source, setSource] = useState<"content" | "body">("body");
  const [name, setName] = useState("");
  const [subject, setSubject] = useState("");
  const [preheader, setPreheader] = useState("");
  const [listId, setListId] = useState(lists[0]?.id ?? "");
  const [contentId, setContentId] = useState("");
  const [body, setBody] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || !subject.trim()) return setProblem("Enter a campaign name and a subject line.");
    if (source === "body" && !body.trim()) return setProblem("Write the email body.");
    const chosen = contentId || newsletters[0]?.id;
    if (source === "content" && !chosen) return setProblem("There is no approved newsletter to use.");
    setProblem(null);
    m.create.mutate({ body: { name: name.trim(), subject: subject.trim(), preheader: preheader.trim() || undefined, list_id: listId, ...(source === "content" ? { content_asset_id: chosen } : { body_text: body }) }, key: key.get() }, { onSuccess: () => { key.reset(); onClose(); } });
  };
  return (
    <Dialog open title="New email campaign" onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" form="email-campaign-form" busy={m.create.isPending}>Save draft</Button></>}>
      <form id="email-campaign-form" className="form" onSubmit={submit} noValidate>
        <TextField label="Campaign name (internal)" required maxLength={160} value={name} onChange={(e) => setName(e.target.value)} />
        <TextField label="Subject line" required maxLength={200} value={subject} onChange={(e) => setSubject(e.target.value)} />
        <TextField label="Preheader (optional)" maxLength={200} value={preheader} onChange={(e) => setPreheader(e.target.value)} />
        <SelectField label="Send to list" value={listId} onChange={(e) => setListId(e.target.value)} hint="Only contacts with granted consent for the list's purpose are emailed.">{lists.map((l) => <option key={l.id} value={l.id}>{l.name} ({l.member_count})</option>)}</SelectField>
        <fieldset className="field">
          <legend>Body</legend>
          <div className="checks">
            <label className="check"><input type="radio" name="source" checked={source === "body"} onChange={() => setSource("body")} /> Write plain text</label>
            <label className="check"><input type="radio" name="source" checked={source === "content"} onChange={() => setSource("content")} /> Use an approved newsletter</label>
          </div>
        </fieldset>
        {source === "body" ? <TextArea label="Email body (plain text)" rows={8} maxLength={100000} value={body} onChange={(e) => setBody(e.target.value)} hint="Your postal address and an unsubscribe link are added automatically." /> : (
          approved.isPending ? <Skeleton lines={1} label="Loading newsletters" /> : newsletters.length === 0 ? <Notice tone="info">No approved newsletters yet. In <Link to="/content">Content Studio</Link>, generate content with the newsletter format and approve it.</Notice> : (
            <SelectField label="Approved newsletter" value={contentId || newsletters[0].id} onChange={(e) => setContentId(e.target.value)} hint="A snapshot of the text is taken and checked again when you schedule.">
              {newsletters.map((c) => <option key={c.id} value={c.id}>{c.title || c.excerpt?.slice(0, 60) || "Untitled newsletter"}</option>)}
            </SelectField>
          )
        )}
        {problem && <Notice tone="danger">{problem}</Notice>}
        {m.create.isError && <Notice tone="danger">{errorMessage(m.create.error)}</Notice>}
      </form>
    </Dialog>
  );
}

function ScheduleDialog({ campaign, senderReady, busy, error, onClose, onSubmit }: { campaign: EmailCampaign; senderReady: boolean; busy: boolean; error: unknown; onClose: () => void; onSubmit: (iso: string | null) => void }) {
  const [when, setWhen] = useState<"now" | "later">("later");
  const [value, setValue] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (when === "now") return onSubmit(null);
    const iso = localToUtcIso(value);
    if (!iso || new Date(iso) <= new Date()) return setProblem("Choose a future date and time.");
    setProblem(null);
    onSubmit(iso);
  };
  return (
    <Dialog open title={`Schedule ${campaign.name}`} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" form="schedule-form" busy={busy}>{when === "now" ? "Send now" : "Schedule"}</Button></>}>
      <form id="schedule-form" className="form" onSubmit={submit} noValidate>
        {!senderReady && <Notice tone="warning">The sender identity is incomplete, so scheduling will be refused. Finish <Link to="/settings/email">Settings, Email</Link> first.</Notice>}
        <p>Subject: <strong>{campaign.subject}</strong>. Messages go only to contacts with granted consent who are not suppressed, up to your monthly email allowance.</p>
        <div className="checks">
          <label className="check"><input type="radio" name="when" checked={when === "later"} onChange={() => setWhen("later")} /> Schedule for later</label>
          <label className="check"><input type="radio" name="when" checked={when === "now"} onChange={() => setWhen("now")} /> Send now</label>
        </div>
        {when === "later" && <TextField label="Send at (your local time)" type="datetime-local" value={value} onChange={(e) => setValue(e.target.value)} error={problem} />}
        {error ? <Notice tone="danger">{errorMessage(error)}</Notice> : null}
      </form>
    </Dialog>
  );
}

function StatsDialog({ campaign, onClose }: { campaign: EmailCampaign; onClose: () => void }) {
  const scope = useScope();
  const q = useEmailCampaignStats(scope, campaign.id, true);
  return (
    <Dialog open title={`Stats: ${campaign.name}`} onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
      {q.isPending ? <Skeleton lines={3} label="Loading stats" /> : q.isError ? <ErrorState error={q.error} onRetry={() => void q.refetch()} title="Could not load stats" /> : (
        <div className="form">
          <p>Status <Badge tone={CAMPAIGN_TONE[q.data.status as EmailCampaignStatus] ?? "neutral"}>{q.data.status}</Badge>. Recipients: <strong>{q.data.recipients}</strong>.</p>
          <dl className="kv">{Object.entries(q.data.messages).map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd>{v}</dd></Fragment>)}</dl>
          {Object.keys(q.data.skipped_reasons).length > 0 && <div><h3>Why messages were skipped</h3><ul className="plain left">{Object.entries(q.data.skipped_reasons).map(([k, v]) => <li key={k}>{k.replace(/_/g, " ")}: {v}</li>)}</ul></div>}
          <div>
            <h3>Provider events</h3>
            {Object.keys(q.data.events).length === 0 ? <p className="muted">No delivery, bounce, complaint, open or click events have been reported. Opens and clicks are only recorded when tracking is enabled in settings and your provider reports them.</p> : <ul className="plain left">{Object.entries(q.data.events).map(([k, v]) => <li key={k}>{k}: {v}</li>)}</ul>}
          </div>
        </div>
      )}
    </Dialog>
  );
}
