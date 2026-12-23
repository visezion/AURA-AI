import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { errorMessage } from "../../api/client";
import { Tabs } from "../../components/Tabs";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, EmptyState, ErrorState, formatDate, Notice, PageHeader, SelectField, Skeleton, TextField } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import { canWriteContent } from "../content/logic";
import { CONTACT_PAGE, STAGES, STAGE_LABEL, useChangeStage, useContacts, useLeads, type Lead, type Stage } from "./api";

export function LeadsPage() {
  const [tab, setTab] = useState<"pipeline" | "contacts">("pipeline");
  const scope = useScope();
  return (
    <>
      <PageHeader title="Leads and Customers" description="Consented contacts from signup forms and attested imports, and the leads you are working." />
      {scope.role === "viewer" && <Notice tone="info">Email addresses are masked for viewers.</Notice>}
      <Tabs label="Leads sections" idPrefix="leads" value={tab} onChange={setTab} tabs={[{ key: "pipeline", label: "Lead pipeline" }, { key: "contacts", label: "Contacts" }]}>
        {tab === "pipeline" ? <Pipeline /> : <Contacts />}
      </Tabs>
    </>
  );
}

function Pipeline() {
  const scope = useScope();
  const toast = useToast();
  const leads = useLeads(scope);
  const change = useChangeStage(scope);
  const canWrite = canWriteContent(scope.role);
  const byStage = useMemo(() => {
    const map = new Map<Stage, Lead[]>(STAGES.map((s) => [s, []]));
    for (const l of leads.data?.items ?? []) map.get(l.stage)?.push(l);
    return map;
  }, [leads.data]);

  if (leads.isPending) return <Skeleton lines={5} label="Loading leads" />;
  if (leads.isError) return <ErrorState error={leads.error} onRetry={() => void leads.refetch()} title="Could not load leads" />;
  if (leads.data.items.length === 0) {
    return (
      <Card>
        <EmptyState title="No leads yet">
          Leads are created from contacts who gave consent. Collect signups with an <Link to="/email">email signup form</Link>, then open a contact under the Contacts tab and create a lead.
        </EmptyState>
      </Card>
    );
  }
  return (
    <>
      {leads.hasNextPage && (
        <Notice tone="info">
          Showing the highest-scoring leads loaded so far.{" "}
          <Button busy={leads.isFetchingNextPage} onClick={() => void leads.fetchNextPage()}>Load more leads</Button>
        </Notice>
      )}
      <p className="muted small">Scores are deterministic and explained per lead: consent quality and signals such as a self-signup form or product interest. Change a lead&apos;s stage with its selector.</p>
      <div className="pipeline" role="list" aria-label="Lead pipeline by stage">
        {STAGES.map((stage) => {
          const items = byStage.get(stage) ?? [];
          return (
            <section key={stage} className="pipeline-col" role="listitem" aria-label={`${STAGE_LABEL[stage]}, ${items.length} leads`}>
              <h3><span>{STAGE_LABEL[stage]}</span><Badge>{items.length}</Badge></h3>
              {items.length === 0 && <p className="small muted">No leads in this stage.</p>}
              {items.map((l) => (
                <div key={l.id} className="lead-card">
                  <Link to={`/leads/contacts/${l.contact_id}`}><strong>{l.contact_name || l.email}</strong></Link>
                  {l.contact_name && <span className="small muted">{l.email}</span>}
                  <span className="small" title={(l.score_explanation ?? []).map((r) => `${r.rule.replace(/_/g, " ")}: +${r.points}`).join(", ")}>Score {l.score}</span>
                  {l.score_explanation && l.score_explanation.length > 0 && <span className="small muted">{l.score_explanation.map((r) => `${r.rule.replace(/_/g, " ")} +${r.points}`).join(", ")}</span>}
                  {l.notes && <span className="small clamp" style={{ maxWidth: "100%" }}>{l.notes}</span>}
                  {canWrite && (
                    <SelectField label={`Stage for ${l.contact_name || l.email}`} value={l.stage} disabled={change.isPending}
                      onChange={(e) => change.mutate({ lead: l, stage: e.target.value as Stage }, { onError: (err) => toast.error(errorMessage(err)), onSuccess: () => toast.success("Stage updated.") })}>
                      {STAGES.map((s) => <option key={s} value={s}>{STAGE_LABEL[s]}</option>)}
                    </SelectField>
                  )}
                </div>
              ))}
            </section>
          );
        })}
      </div>
    </>
  );
}

function Contacts() {
  const scope = useScope();
  const [q, setQ] = useState("");
  const [applied, setApplied] = useState("");
  const [status, setStatus] = useState("");
  const [offset, setOffset] = useState(0);
  const list = useContacts(scope, applied, status, offset);
  const total = list.data?.total ?? 0;

  return (
    <Card>
      <form className="filters" role="search" onSubmit={(e) => { e.preventDefault(); setOffset(0); setApplied(q.trim()); }}>
        <TextField label="Search by name or exact email" value={q} onChange={(e) => setQ(e.target.value)} maxLength={100} />
        <SelectField label="Status" value={status} onChange={(e) => { setStatus(e.target.value); setOffset(0); }}>
          <option value="">All</option>
          <option value="active">Active</option>
          <option value="suppressed">Suppressed</option>
        </SelectField>
        <div style={{ alignSelf: "end" }}><Button type="submit">Search</Button></div>
      </form>
      {list.isPending ? <Skeleton lines={5} label="Loading contacts" /> : list.isError ? <ErrorState error={list.error} onRetry={() => void list.refetch()} title="Could not load contacts" /> : list.data.items.length === 0 ? (
        applied || status ? <EmptyState title="No contacts match">Try a different search or status.</EmptyState> : (
          <EmptyState title="No contacts yet">Contacts appear when someone confirms a signup form, or when you import a list with a consent attestation. There is no purchased-list or manual-add path by design. Start in <Link to="/email">Email</Link>.</EmptyState>
        )
      ) : (
        <>
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Contacts</caption>
              <thead><tr><th>Contact</th><th>Status</th><th>Newsletter consent</th><th>Product updates consent</th><th>Source</th><th>Added</th></tr></thead>
              <tbody>
                {list.data.items.map((c) => (
                  <tr key={c.id}>
                    <td><Link to={`/leads/contacts/${c.id}`}><strong>{c.name || c.email}</strong></Link>{c.name && <div className="small muted">{c.email}</div>}</td>
                    <td><Badge tone={c.status === "active" ? "success" : "warning"}>{c.status}</Badge></td>
                    <td>{c.newsletter_consent ?? <span className="muted">none</span>}</td>
                    <td>{c.product_updates_consent ?? <span className="muted">none</span>}</td>
                    <td>{c.source}</td>
                    <td>{formatDate(c.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <nav className="pager" aria-label="Contacts pages">
            <Button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - CONTACT_PAGE))}>Previous</Button>
            <span className="small muted">{offset + 1} to {Math.min(offset + CONTACT_PAGE, total)} of {total}</span>
            <Button disabled={offset + CONTACT_PAGE >= total} onClick={() => setOffset(offset + CONTACT_PAGE)}>Next</Button>
          </nav>
        </>
      )}
    </Card>
  );
}
