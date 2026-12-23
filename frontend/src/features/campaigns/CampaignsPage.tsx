import { Plus } from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { errorMessage } from "../../api/client";
import type { Product } from "../../api/types";
import { useSubmitKey } from "../../api/useSubmitKey";
import { Dialog } from "../../components/Dialog";
import { TagInput } from "../../components/TagInput";
import { Badge, Button, Card, EmptyState, ErrorState, formatDate, Notice, PageHeader, SelectField, Skeleton, TextArea, TextField } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import { canWriteContent } from "../content/logic";
import { useProducts } from "../products/api";
import { CAMPAIGN_CHANNELS, METRICS, OBJECTIVES, STATUS_TONE, useCampaigns, useCreateCampaign, useUpdateCampaign, type Campaign, type CampaignChannel, type CampaignInput, type CampaignStatus, type MetricKey, type Objective } from "./api";

const STATUSES: CampaignStatus[] = ["draft", "active", "paused", "completed", "archived"];

export function CampaignsPage() {
  const scope = useScope();
  const [status, setStatus] = useState<CampaignStatus | "">("");
  // ?new=1 (from the home command bar) opens the create dialog once.
  const [params, setParams] = useSearchParams();
  const [creating, setCreating] = useState(() => params.get("new") === "1" && canWriteContent(scope.role));
  useEffect(() => {
    if (params.has("new")) { const next = new URLSearchParams(params); next.delete("new"); setParams(next, { replace: true }); }
  }, [params, setParams]);
  const list = useCampaigns(scope, status);
  const productsQuery = useProducts(scope, "active");
  const products: Product[] = useMemo(() => productsQuery.data?.pages.flatMap((p) => p.items) ?? [], [productsQuery.data]);
  const names = useMemo(() => new Map(products.map((p) => [p.id, p.name])), [products]);
  const items = list.data?.items ?? [];
  const canWrite = canWriteContent(scope.role);

  return (
    <>
      <PageHeader
        title="Marketing Campaigns"
        description="Plan campaigns per product, let the Marketing Director propose a strategy, and choose how much runs automatically."
        actions={canWrite ? <Button variant="primary" onClick={() => setCreating(true)}><Plus size={16} aria-hidden="true" /> New campaign</Button> : undefined}
      />
      <Card>
        <div className="filters">
          <SelectField label="Status" value={status} onChange={(e) => setStatus(e.target.value as CampaignStatus | "")}>
            <option value="">All statuses</option>
            {STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
          </SelectField>
        </div>
        {list.isPending ? <Skeleton lines={4} label="Loading campaigns" /> : list.isError ? <ErrorState error={list.error} onRetry={() => void list.refetch()} title="Could not load campaigns" /> : items.length === 0 ? (
          status ? <EmptyState title={`No ${status} campaigns`}>Choose another status to see more.</EmptyState> : (
            <EmptyState title="No campaigns yet" action={canWrite ? <Button variant="primary" onClick={() => setCreating(true)}>Create your first campaign</Button> : undefined}>
              A campaign ties a product to an objective, channels and a posting cadence. Campaigns have no budget: AURA does not manage ad spend. Register a product and add knowledge sources first so drafts can be grounded.
            </EmptyState>
          )
        ) : (
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Campaigns</caption>
              <thead><tr><th>Campaign</th><th>Product</th><th>Objective</th><th>Status</th><th>Dates</th><th>Channels</th></tr></thead>
              <tbody>
                {items.map((c) => (
                  <tr key={c.id}>
                    <td><Link to={`/campaigns/${c.id}`}><strong>{c.name}</strong></Link></td>
                    <td>{names.get(c.product_id) ?? "-"}</td>
                    <td>{c.objective}</td>
                    <td><Badge tone={STATUS_TONE[c.status]}>{c.status}</Badge></td>
                    <td>{c.start_date}{c.end_date ? ` to ${c.end_date}` : " (open ended)"}</td>
                    <td>{c.channels.join(", ")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {list.hasNextPage && <div className="more"><Button busy={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>Load more</Button></div>}
      </Card>
      {creating && <CampaignFormDialog products={products} onClose={() => setCreating(false)} />}
    </>
  );
}

export function CampaignFormDialog({ products, campaign, onClose }: { products: Product[]; campaign?: Campaign; onClose: () => void }) {
  const scope = useScope();
  const navigate = useNavigate();
  const key = useSubmitKey();
  const create = useCreateCampaign(scope);
  const update = useUpdateCampaign(scope, campaign?.id ?? "");
  const [chosenProduct, setProductId] = useState(campaign?.product_id ?? "");
  const productId = chosenProduct || (products[0]?.id ?? "");
  const [name, setName] = useState(campaign?.name ?? "");
  const [objective, setObjective] = useState<Objective>(campaign?.objective ?? "awareness");
  const [start, setStart] = useState(campaign?.start_date ?? new Date().toISOString().slice(0, 10));
  const [end, setEnd] = useState(campaign?.end_date ?? "");
  const [channels, setChannels] = useState<CampaignChannel[]>(campaign?.channels ?? ["mastodon"]);
  const [cadence, setCadence] = useState<Record<string, string>>(Object.fromEntries(Object.entries(campaign?.cadence ?? {}).map(([k, v]) => [k, String(v)])));
  const [audience, setAudience] = useState(campaign?.audience_notes ?? "");
  const [messages, setMessages] = useState<string[]>(campaign?.key_messages ?? []);
  const [metrics, setMetrics] = useState<Record<string, string>>(Object.fromEntries(Object.entries(campaign?.success_metrics ?? {}).map(([k, v]) => [k, String(v)])));
  const [formError, setFormError] = useState<string | null>(null);
  const busy = create.isPending || update.isPending;
  const mutationError = create.error ?? update.error;

  const toggle = (c: CampaignChannel) => setChannels((cur) => (cur.includes(c) ? cur.filter((x) => x !== c) : [...cur, c]));

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    if (!name.trim()) return setFormError("Enter a campaign name.");
    if (!campaign && !productId) return setFormError("Choose a product.");
    if (channels.length === 0) return setFormError("Select at least one channel.");
    if (messages.length > 8) return setFormError("Use at most 8 key messages.");
    if (end && end < start) return setFormError("The end date must not be before the start date.");
    const cadenceOut: Partial<Record<CampaignChannel, number>> = {};
    for (const c of channels) {
      const raw = cadence[c];
      if (raw === undefined || raw === "") continue;
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > 21) return setFormError(`Posts per week for ${c} must be a whole number from 1 to 21.`);
      cadenceOut[c] = n;
    }
    const metricsOut: Partial<Record<MetricKey, number>> = {};
    for (const m of METRICS) {
      const raw = metrics[m];
      if (raw === undefined || raw === "") continue;
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) return setFormError(`The ${m} target must be a whole number of at least 1.`);
      metricsOut[m] = n;
    }
    const body = { name: name.trim(), objective, start_date: start, end_date: end || null, channels, cadence: cadenceOut, audience_notes: campaign ? audience.trim() : audience.trim() || null, key_messages: messages.map((m) => m.trim()).filter(Boolean), success_metrics: metricsOut };
    if (campaign) {
      update.mutate({ ...body, version: campaign.version }, { onSuccess: onClose });
    } else {
      create.mutate({ body: { ...body, product_id: productId }, key: key.get() }, { onSuccess: (created) => { key.reset(); onClose(); navigate(`/campaigns/${created.id}`); } });
    }
  };

  return (
    <Dialog open title={campaign ? "Edit campaign" : "New campaign"} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" form="campaign-form" busy={busy}>{campaign ? "Save changes" : "Create campaign"}</Button></>}>
      <form id="campaign-form" className="form" onSubmit={submit} noValidate>
        {!campaign && (
          <SelectField label="Product" value={productId} onChange={(e) => setProductId(e.target.value)} required>
            {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </SelectField>
        )}
        <TextField label="Name" required maxLength={160} value={name} onChange={(e) => setName(e.target.value)} />
        <SelectField label="Objective" value={objective} onChange={(e) => setObjective(e.target.value as Objective)}>
          {OBJECTIVES.map((o) => <option key={o} value={o}>{o}</option>)}
        </SelectField>
        <div className="grid-2">
          <TextField label="Start date" type="date" required value={start} onChange={(e) => setStart(e.target.value)} />
          <TextField label="End date (optional)" type="date" value={end} onChange={(e) => setEnd(e.target.value)} />
        </div>
        <fieldset className="field">
          <legend>Channels</legend>
          <div className="checks">
            {CAMPAIGN_CHANNELS.map((c) => (
              <label key={c} className="check"><input type="checkbox" checked={channels.includes(c)} onChange={() => toggle(c)} /> {c}</label>
            ))}
          </div>
          <p className="hint">Automated scheduling is available for Mastodon and Bluesky. Blog and email slots wait for you to publish.</p>
        </fieldset>
        {channels.length > 0 && (
          <fieldset className="field">
            <legend>Cadence (posts per week, 1 to 21)</legend>
            <div className="filters">
              {channels.map((c) => <TextField key={c} label={c} type="number" min={1} max={21} value={cadence[c] ?? ""} onChange={(e) => setCadence((cur) => ({ ...cur, [c]: e.target.value }))} />)}
            </div>
            <p className="hint">A campaign needs a cadence on at least one channel before it can be activated.</p>
          </fieldset>
        )}
        <TextArea label="Audience notes (optional)" rows={3} maxLength={2000} value={audience} onChange={(e) => setAudience(e.target.value)} />
        <TagInput label="Key messages" value={messages} onChange={setMessages} hint="Up to 8. The strategy run can propose these for you." />
        {messages.length > 8 && <Notice tone="warning">Only 8 key messages are allowed.</Notice>}
        <fieldset className="field">
          <legend>Success metrics (targets, optional)</legend>
          <div className="filters">
            {METRICS.map((m) => <TextField key={m} label={`Total ${m}`} type="number" min={1} value={metrics[m] ?? ""} onChange={(e) => setMetrics((cur) => ({ ...cur, [m]: e.target.value }))} />)}
          </div>
          <p className="hint">Only engagement that the platforms report back (likes, reposts, replies) can be measured. There is no budget field: AURA does not manage ad spend.</p>
        </fieldset>
        {formError && <Notice tone="danger">{formError}</Notice>}
        {mutationError ? <Notice tone="danger">{errorMessage(mutationError)}</Notice> : null}
      </form>
    </Dialog>
  );
}
