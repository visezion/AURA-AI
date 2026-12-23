import { Plus } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { errorMessage } from "../../api/client";
import { useSubmitKey } from "../../api/useSubmitKey";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Dialog } from "../../components/Dialog";
import { ProductGate } from "../../components/ProductGate";
import { Tabs } from "../../components/Tabs";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, EmptyState, ErrorState, Notice, PageHeader, SelectField, Skeleton, TextArea, TextField } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import { canWriteContent } from "../content/logic";
import { safeHttpUrl } from "../knowledge/api";
import { useCompetitorMutations, useCompetitors, type Competitor } from "./api";
import { FindingsList, KeywordsCard, RunPanel } from "./ResearchViews";

export function MarketIntelligencePage() {
  const [tab, setTab] = useState<"market" | "audience">("market");
  return (
    <>
      <PageHeader title="Market Intelligence" description="Source-cited briefings on your market and audience. Every finding shows its sources or says it is inferred from your product knowledge." />
      <ProductGate>
        {(product) => (
          <Tabs label="Research type" idPrefix="mi" value={tab} onChange={setTab} tabs={[{ key: "market", label: "Market" }, { key: "audience", label: "Audience" }]}>
            <RunPanel key={`${product.id}-${tab}`} productId={product.id} kind={tab} title={tab === "market" ? "Research the market" : "Research the audience"}
              focusHint={tab === "market" ? "For example: trends in privacy-friendly analytics." : "For example: where do small agencies discuss reporting tools?"} actionLabel={tab === "market" ? "Run market research" : "Run audience research"} />
            <Card title="Findings">
              <FindingsList productId={product.id} kind={tab} emptyTitle="No findings yet" emptyText="Run research above. Results appear here with their sources and a confidence level." />
            </Card>
          </Tabs>
        )}
      </ProductGate>
    </>
  );
}

export function SeoPage() {
  return (
    <>
      <PageHeader title="SEO Management" description="Keyword ideas and content gaps for the selected product, from public pages and your own knowledge." />
      <ProductGate>
        {(product) => (
          <>
            <RunPanel key={product.id} productId={product.id} kind="seo" title="Run SEO research" focusHint="For example: topics a first-time buyer searches for." actionLabel="Run SEO research" />
            <KeywordsCard productId={product.id} />
            <Card title="Content gaps">
              <p className="muted">Topics your audience may search for that your content does not cover yet. Use them as ideas in the <Link to="/content">Content Studio</Link>.</p>
              <FindingsList productId={product.id} kind="seo" filter={(f) => "topic" in (f.details ?? {})} emptyTitle="No content gaps found yet" emptyText="Content gaps appear after an SEO research run finds topics your sources do not cover." />
            </Card>
            <Card title="Other SEO findings">
              <FindingsList productId={product.id} kind="seo" filter={(f) => !("topic" in (f.details ?? {}))} emptyTitle="No other SEO findings" emptyText="General observations from SEO research runs appear here." />
            </Card>
          </>
        )}
      </ProductGate>
    </>
  );
}

const STATUS_TONE = { active: "success", suggested: "info", archived: "neutral" } as const;

export function CompetitorsPage() {
  return (
    <>
      <PageHeader title="Competitor Analysis" description="Track competitors for each product. Only active competitors are read, and only their public homepage and pricing page, respecting robots.txt." />
      <ProductGate>{(product) => <CompetitorsBody key={product.id} productId={product.id} />}</ProductGate>
    </>
  );
}

function CompetitorsBody({ productId }: { productId: string }) {
  const scope = useScope();
  const toast = useToast();
  const canWrite = canWriteContent(scope.role);
  const [status, setStatus] = useState("");
  const [editing, setEditing] = useState<Competitor | "new" | null>(null);
  const [deleting, setDeleting] = useState<Competitor | null>(null);
  const list = useCompetitors(scope, productId, status);
  const m = useCompetitorMutations(scope, productId);

  const setCompetitorStatus = (c: Competitor, next: "active" | "archived") =>
    m.update.mutate({ id: c.id, body: { status: next } }, { onSuccess: () => toast.success(next === "active" ? `${c.name} is now active.` : `${c.name} archived.`), onError: (e) => toast.error(errorMessage(e)) });

  return (
    <>
      <Card title="Competitors" actions={canWrite ? <Button variant="primary" onClick={() => setEditing("new")}><Plus size={16} aria-hidden="true" /> Add competitor</Button> : undefined}>
        <div className="filters">
          <SelectField label="Status" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">All statuses</option>
            <option value="active">Active</option>
            <option value="suggested">Suggested</option>
            <option value="archived">Archived</option>
          </SelectField>
        </div>
        {list.isPending ? <Skeleton lines={3} label="Loading competitors" /> : list.isError ? <ErrorState error={list.error} onRetry={() => void list.refetch()} title="Could not load competitors" /> : list.data.length === 0 ? (
          <EmptyState title="No competitors yet" action={canWrite ? <Button variant="primary" onClick={() => setEditing("new")}>Add a competitor</Button> : undefined}>
            Add the competitors you know. Competitor research can also suggest more; suggestions are never fetched until you activate them.
          </EmptyState>
        ) : (
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Competitors</caption>
              <thead><tr><th>Name</th><th>Website</th><th>Status</th><th>Source</th><th><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>
                {list.data.map((c) => {
                  const href = safeHttpUrl(c.website.includes("://") ? c.website : `https://${c.website}`);
                  return (
                    <tr key={c.id}>
                      <td><strong>{c.name}</strong>{c.notes && <div className="small muted clamp">{c.notes}</div>}</td>
                      <td>{href ? <a href={href} target="_blank" rel="noopener noreferrer">{c.website}<span className="sr-only"> (opens in a new tab)</span></a> : c.website}</td>
                      <td><Badge tone={STATUS_TONE[c.status]}>{c.status}</Badge></td>
                      <td>{c.source}</td>
                      <td>
                        {canWrite && (
                          <div className="row-actions">
                            {c.status === "suggested" && <Button variant="primary" onClick={() => setCompetitorStatus(c, "active")} aria-label={`Activate ${c.name}`}>Activate</Button>}
                            {c.status === "archived" && <Button onClick={() => setCompetitorStatus(c, "active")} aria-label={`Reactivate ${c.name}`}>Reactivate</Button>}
                            {c.status !== "archived" && <Button onClick={() => setCompetitorStatus(c, "archived")} aria-label={`Archive ${c.name}`}>Archive</Button>}
                            <Button onClick={() => setEditing(c)} aria-label={`Edit ${c.name}`}>Edit</Button>
                            <Button variant="danger" onClick={() => setDeleting(c)} aria-label={`Delete ${c.name}`}>Delete</Button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <RunPanel productId={productId} kind="competitor" title="Run competitor research" focusHint="For example: compare pricing and onboarding." actionLabel="Run competitor research" />
      <Card title="Findings">
        <FindingsList productId={productId} kind="competitor" emptyTitle="No competitor findings yet" emptyText="Activate at least one competitor, then run competitor research. Pricing is copied from the page or marked unknown." />
      </Card>
      {editing && <CompetitorDialog productId={productId} competitor={editing === "new" ? undefined : editing} onClose={() => setEditing(null)} />}
      {deleting && (
        <ConfirmDialog open title="Delete competitor" confirmLabel="Delete" danger busy={m.remove.isPending} error={m.remove.error} onClose={() => { setDeleting(null); m.remove.reset(); }}
          onConfirm={() => m.remove.mutate(deleting.id, { onSuccess: () => { toast.success("Competitor deleted."); setDeleting(null); } })}>
          <p>Delete <strong>{deleting.name}</strong>? Existing findings are kept. Archive it instead to stop researching it but keep the record.</p>
        </ConfirmDialog>
      )}
    </>
  );
}

function CompetitorDialog({ productId, competitor, onClose }: { productId: string; competitor?: Competitor; onClose: () => void }) {
  const scope = useScope();
  const key = useSubmitKey();
  const m = useCompetitorMutations(scope, productId);
  const [name, setName] = useState(competitor?.name ?? "");
  const [website, setWebsite] = useState(competitor?.website ?? "");
  const [notes, setNotes] = useState(competitor?.notes ?? "");
  const [problem, setProblem] = useState<string | null>(null);
  const busy = m.create.isPending || m.update.isPending;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || !website.trim()) return setProblem("Name and website are required.");
    setProblem(null);
    if (competitor) m.update.mutate({ id: competitor.id, body: { name: name.trim(), website: website.trim(), notes: notes.trim() || null } }, { onSuccess: onClose });
    else m.create.mutate({ body: { name: name.trim(), website: website.trim(), notes: notes.trim() || undefined }, key: key.get() }, { onSuccess: () => { key.reset(); onClose(); } });
  };
  return (
    <Dialog open title={competitor ? "Edit competitor" : "Add competitor"} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" form="competitor-form" busy={busy}>Save</Button></>}>
      <form id="competitor-form" className="form" onSubmit={submit} noValidate>
        <TextField label="Name" required maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
        <TextField label="Website" required maxLength={2048} value={website} onChange={(e) => setWebsite(e.target.value)} placeholder="https://competitor.example" hint="Only public http(s) sites are read." />
        <TextArea label="Notes (optional)" rows={3} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} />
        {problem && <Notice tone="danger">{problem}</Notice>}
        {(m.create.error ?? m.update.error) ? <Notice tone="danger">{errorMessage(m.create.error ?? m.update.error)}</Notice> : null}
      </form>
    </Dialog>
  );
}
