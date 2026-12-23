import { ArrowLeft, Download, Trash2, UserPlus } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { errorMessage } from "../../api/client";
import { useSubmitKey } from "../../api/useSubmitKey";
import { Dialog } from "../../components/Dialog";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, ErrorState, formatDate, Notice, PageHeader, Skeleton, TextField } from "../../components/ui";
import { useScope, useTenancy } from "../../tenancy/TenancyProvider";
import { canWriteContent } from "../content/logic";
import { exportContact, useContact, useCreateLead, useEraseContact, useLeads } from "./api";

export function ContactDetailPage() {
  const { contactId = "" } = useParams();
  const scope = useScope();
  const { isAdmin } = useTenancy();
  const toast = useToast();
  const navigate = useNavigate();
  const key = useSubmitKey();
  const q = useContact(scope, contactId);
  const leads = useLeads(scope);
  const createLead = useCreateLead(scope);
  const erase = useEraseContact(scope, contactId);
  const [erasing, setErasing] = useState(false);
  const [typed, setTyped] = useState("");
  const [exporting, setExporting] = useState(false);

  if (q.isPending) return <Skeleton lines={6} label="Loading contact" />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} title="Could not load contact" />;
  const c = q.data;
  const existingLead = leads.data?.items.find((l) => l.contact_id === c.id);
  const canWrite = canWriteContent(scope.role);

  const doExport = async () => {
    setExporting(true);
    try {
      const data = await exportContact(scope, c.id);
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = `contact-${c.id}.json`;
      a.click();
      URL.revokeObjectURL(url);
      toast.success("Contact data exported.");
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setExporting(false);
    }
  };

  return (
    <>
      <p><Link to="/leads" className="back"><ArrowLeft size={14} aria-hidden="true" /> All leads and contacts</Link></p>
      <PageHeader
        title={c.name || c.email}
        description={c.name ? c.email : undefined}
        actions={
          <>
            <Badge tone={c.status === "active" ? "success" : "warning"}>{c.status}</Badge>
            {canWrite && !existingLead && leads.isSuccess && (
              <Button variant="primary" busy={createLead.isPending} onClick={() => createLead.mutate({ body: { contact_id: c.id }, key: key.get() }, { onSuccess: () => { key.reset(); toast.success("Lead created."); }, onError: (e) => toast.error(errorMessage(e)) })}>
                <UserPlus size={16} aria-hidden="true" /> Create lead
              </Button>
            )}
            {isAdmin && <Button busy={exporting} onClick={() => void doExport()}><Download size={16} aria-hidden="true" /> Export data</Button>}
            {isAdmin && <Button variant="danger" onClick={() => setErasing(true)}><Trash2 size={16} aria-hidden="true" /> Erase</Button>}
          </>
        }
      />
      {scope.role === "viewer" && <Notice tone="info">The email address is masked for viewers.</Notice>}
      {existingLead && <Notice tone="info">This contact is already a lead in stage <strong>{existingLead.stage}</strong>. <Link to="/leads">Open the pipeline</Link>.</Notice>}
      <Card title="Details">
        <dl className="kv">
          <dt>Email</dt><dd>{c.email}</dd>
          <dt>Source</dt><dd>{c.source}</dd>
          <dt>Added</dt><dd>{formatDate(c.created_at)}</dd>
          <dt>Lists</dt><dd>{c.lists.length ? c.lists.map((l) => l.name).join(", ") : <span className="muted">Not on any list</span>}</dd>
        </dl>
      </Card>
      <Card title="Consent history">
        <p className="muted small">An append-only record. The latest entry per purpose decides whether this contact may be emailed.</p>
        {c.consents.length === 0 ? <p className="muted">No consent has been recorded for this contact.</p> : (
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Consent history</caption>
              <thead><tr><th>When</th><th>Purpose</th><th>Method</th><th>Status</th></tr></thead>
              <tbody>{c.consents.map((e, i) => <tr key={i}><td>{formatDate(e.created_at)}</td><td>{e.purpose.replace(/_/g, " ")}</td><td>{e.method.replace(/_/g, " ")}</td><td><Badge tone={e.status === "granted" ? "success" : e.status === "pending" ? "info" : "warning"}>{e.status}</Badge></td></tr>)}</tbody>
            </table>
          </div>
        )}
      </Card>
      <Dialog open={erasing} title="Erase this contact permanently" onClose={() => { setErasing(false); setTyped(""); erase.reset(); }}
        footer={<><Button onClick={() => { setErasing(false); setTyped(""); erase.reset(); }}>Cancel</Button>
          <Button variant="danger" busy={erase.isPending} disabled={typed !== "ERASE"} onClick={() => erase.mutate(undefined, { onSuccess: () => { toast.success("Contact erased."); navigate("/leads"); } })}>Erase permanently</Button></>}>
        <div className="form">
          <Notice tone="danger">This deletes the contact, their consents, list memberships, message history and any lead. It cannot be undone. Only a keyed hash of the address is kept so they are never emailed again.</Notice>
          <p>If you need a copy for the person, use Export data first.</p>
          <TextField label="Type ERASE to confirm" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
          {erase.isError && <Notice tone="danger">{errorMessage(erase.error)}</Notice>}
        </div>
      </Dialog>
    </>
  );
}
