import { Plus } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { Experiment, ExperimentArtifactKind, ExperimentMetric, ExperimentStatus } from "../../api/types";
import { useSubmitKey } from "../../api/useSubmitKey";
import { Dialog } from "../../components/Dialog";
import { Badge, Button, Card, EmptyState, ErrorState, formatDate, Notice, PageHeader, SelectField, Skeleton, TextArea, TextField } from "../../components/ui";
import { errorMessage } from "../../api/client";
import { useScope } from "../../tenancy/TenancyProvider";
import { useTrackedLinks } from "../analytics/api";
import { localToUtcIso } from "../content/logic";
import { useEmailCampaigns } from "../email/api";
import { useProducts } from "../products/api";
import { useCreateExperiment, useExperimentMetrics, useExperiments } from "./api";
import { canWriteExperiments, STATUS_LABEL, STATUS_TONE } from "./logic";

const STATUSES: ExperimentStatus[] = ["draft", "running", "ready_to_conclude", "stopped", "concluded"];

export function ExperimentsPage() {
  const scope = useScope();
  const [status, setStatus] = useState<ExperimentStatus | "">("");
  const [creating, setCreating] = useState(false);
  const list = useExperiments(scope, status);
  const items = list.data?.items ?? [];
  const canWrite = canWriteExperiments(scope.role);
  return (
    <>
      <PageHeader
        title="Experiments"
        description="Compare marketing variants on recorded events only. A winner is declared only when the stopping condition is met and the difference is statistically significant."
        actions={canWrite ? <Button variant="primary" onClick={() => setCreating(true)}><Plus size={16} aria-hidden="true" /> New experiment</Button> : undefined}
      />
      <Card>
        <div className="filters">
          <SelectField label="Status" value={status} onChange={(e) => setStatus(e.target.value as ExperimentStatus | "")}>
            <option value="">All statuses</option>
            {STATUSES.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
          </SelectField>
        </div>
        {list.isPending ? <Skeleton lines={4} label="Loading experiments" /> : list.isError ? <ErrorState error={list.error} onRetry={() => void list.refetch()} title="Could not load experiments" /> : items.length === 0 ? (
          <EmptyState title={status ? `No ${STATUS_LABEL[status as ExperimentStatus].toLowerCase()} experiments` : "No experiments yet"} action={canWrite && !status ? <Button variant="primary" onClick={() => setCreating(true)}>Create your first experiment</Button> : undefined}>
            An experiment compares two to four variants, each linked to a tracked link or an email campaign, on one recorded metric. It never changes anything by itself.
          </EmptyState>
        ) : (
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Experiments</caption>
              <thead><tr><th>Experiment</th><th>Metric</th><th>Status</th><th>Period</th><th>Variants</th></tr></thead>
              <tbody>
                {items.map((e: Experiment) => (
                  <tr key={e.id}>
                    <td><Link to={`/experiments/${e.id}`}><strong>{e.name}</strong></Link></td>
                    <td>{e.metric.replaceAll("_", " ")}</td>
                    <td><Badge tone={STATUS_TONE[e.status]}>{STATUS_LABEL[e.status]}</Badge></td>
                    <td>{formatDate(e.starts_at)} to {formatDate(e.ends_at)}</td>
                    <td>{e.variants.length}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {list.hasNextPage && <div className="more"><Button busy={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>Load more</Button></div>}
      </Card>
      {creating && <ExperimentFormDialog onClose={() => setCreating(false)} />}
    </>
  );
}

type Draft = { name: string; artifact: string };
const dayLocal = (offsetDays: number) => {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  d.setSeconds(0, 0);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};

export function ExperimentFormDialog({ onClose }: { onClose: () => void }) {
  const scope = useScope();
  const navigate = useNavigate();
  const key = useSubmitKey();
  const create = useCreateExperiment(scope);
  const metrics = useExperimentMetrics(scope);
  const products = useProducts(scope, "active");
  const links = useTrackedLinks(scope);
  const campaigns = useEmailCampaigns(scope, "");
  const [name, setName] = useState("");
  const [hypothesis, setHypothesis] = useState("");
  const [metric, setMetric] = useState<ExperimentMetric>("link_clicks");
  const [goal, setGoal] = useState("");
  const [productId, setProductId] = useState("");
  const [minSample, setMinSample] = useState("100");
  const [alpha, setAlpha] = useState("0.05");
  const [stopRule, setStopRule] = useState<"end_date" | "min_sample">("end_date");
  const [startsAt, setStartsAt] = useState(() => dayLocal(0));
  const [endsAt, setEndsAt] = useState(() => dayLocal(14));
  const [control, setControl] = useState(0);
  const [variants, setVariants] = useState<Draft[]>([{ name: "Control", artifact: "" }, { name: "Variant B", artifact: "" }]);
  const [formError, setFormError] = useState<string | null>(null);

  const info = metrics.data?.find((m) => m.key === metric);
  const kind: ExperimentArtifactKind = info?.artifact_kinds.includes("email_campaign") ? "email_campaign" : "tracked_link";
  const options = useMemo(() => {
    if (kind === "email_campaign") return (campaigns.data?.items ?? []).map((c) => ({ id: c.id, label: `${c.name} (${c.status})` }));
    return (links.data ?? []).map((l) => ({ id: l.id, label: l.label ? `${l.label} (/l/${l.slug})` : `/l/${l.slug}` }));
  }, [kind, campaigns.data, links.data]);
  const productList = useMemo(() => products.data?.pages.flatMap((p) => p.items) ?? [], [products.data]);

  const setVariant = (index: number, patch: Partial<Draft>) => setVariants((cur) => cur.map((v, i) => (i === index ? { ...v, ...patch } : v)));
  const onMetric = (value: ExperimentMetric) => { setMetric(value); setVariants((cur) => cur.map((v) => ({ ...v, artifact: "" }))); };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    const start = localToUtcIso(startsAt);
    const end = localToUtcIso(endsAt);
    const sample = Number(minSample);
    if (!name.trim()) return setFormError("Enter a name.");
    if (hypothesis.trim().length < 10) return setFormError("State a hypothesis of at least 10 characters.");
    if (info?.requires_goal && !goal.trim()) return setFormError("Enter the analytics goal event name to measure.");
    if (!Number.isInteger(sample) || sample < 20) return setFormError("The minimum sample must be a whole number of at least 20.");
    if (!start || !end || end <= start) return setFormError("The end must be after the start.");
    if (variants.some((v) => !v.name.trim() || !v.artifact)) return setFormError("Give every variant a name and choose its artifact.");
    if (new Set(variants.map((v) => v.artifact)).size !== variants.length) return setFormError("Each variant needs a different artifact.");
    const body = {
      name: name.trim(), hypothesis: hypothesis.trim(), product_id: productId || null, metric, goal_name: info?.requires_goal ? goal.trim() : null,
      alpha: Number(alpha), min_sample: sample, stop_rule: stopRule, starts_at: start, ends_at: end,
      variants: variants.map((v, i) => ({ name: v.name.trim(), is_control: i === control, artifact_kind: kind, artifact_id: v.artifact })),
    };
    create.mutate({ body, key: key.get(body) }, { onSuccess: (created) => { key.reset(); onClose(); navigate(`/experiments/${created.id}`); } });
  };

  return (
    <Dialog open title="New experiment" onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" form="experiment-form" busy={create.isPending}>Create draft</Button></>}>
      <form id="experiment-form" className="form" onSubmit={submit} noValidate>
        <TextField label="Name" required maxLength={160} value={name} onChange={(e) => setName(e.target.value)} />
        <TextArea label="Hypothesis" required rows={3} maxLength={2000} hint="What do you expect to change, and why?" value={hypothesis} onChange={(e) => setHypothesis(e.target.value)} />
        <SelectField label="Metric" value={metric} onChange={(e) => onMetric(e.target.value as ExperimentMetric)} hint={info?.description}>
          {(metrics.data ?? []).map((m) => <option key={m.key} value={m.key}>{m.label}</option>)}
          {!metrics.data && <option value="link_clicks">Tracked-link clicks</option>}
        </SelectField>
        {info && info.caveats.length > 0 && <Notice tone="info">{info.caveats.join(" ")}</Notice>}
        {info?.requires_goal && <TextField label="Goal event name" required maxLength={64} hint="The analytics event (for example signup) that counts as a conversion." value={goal} onChange={(e) => setGoal(e.target.value)} />}
        <SelectField label="Product (optional)" value={productId} onChange={(e) => setProductId(e.target.value)}>
          <option value="">Not product-specific</option>
          {productList.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </SelectField>
        <div className="grid-2">
          <TextField label="Starts" type="datetime-local" required value={startsAt} onChange={(e) => setStartsAt(e.target.value)} />
          <TextField label="Ends" type="datetime-local" required value={endsAt} onChange={(e) => setEndsAt(e.target.value)} />
        </div>
        <div className="grid-2">
          <TextField label="Minimum sample per variant" type="number" min={20} required hint="Clicks, or recipients/visitors for rate metrics." value={minSample} onChange={(e) => setMinSample(e.target.value)} />
          <SelectField label="Significance level (alpha)" value={alpha} onChange={(e) => setAlpha(e.target.value)}>
            <option value="0.1">0.10</option><option value="0.05">0.05</option><option value="0.01">0.01</option>
          </SelectField>
        </div>
        <SelectField label="Stopping condition" value={stopRule} onChange={(e) => setStopRule(e.target.value as "end_date" | "min_sample")} hint="The end date always stops the experiment. Stopping at the minimum sample tests once, at that point.">
          <option value="end_date">End date reached</option>
          <option value="min_sample">Minimum sample reached (or end date)</option>
        </SelectField>
        <fieldset className="form">
          <legend>Variants (2 to 4)</legend>
          {variants.map((v, i) => (
            <div className="grid-2" key={i}>
              <TextField label={`Variant ${i + 1} name`} value={v.name} maxLength={80} onChange={(e) => setVariant(i, { name: e.target.value })} />
              <SelectField label={kind === "email_campaign" ? "Email campaign" : "Tracked link"} value={v.artifact} onChange={(e) => setVariant(i, { artifact: e.target.value })}>
                <option value="">Choose</option>
                {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
              </SelectField>
              <label><input type="radio" name="control" checked={control === i} onChange={() => setControl(i)} /> Control (baseline)</label>
              {variants.length > 2 && <Button onClick={() => { setVariants((cur) => cur.filter((_, j) => j !== i)); setControl((c) => (c === i ? 0 : c > i ? c - 1 : c)); }}>Remove</Button>}
            </div>
          ))}
          {variants.length < 4 && <Button onClick={() => setVariants((cur) => [...cur, { name: `Variant ${String.fromCharCode(65 + cur.length)}`, artifact: "" }])}>Add variant</Button>}
        </fieldset>
        {options.length === 0 && <Notice tone="warning">{kind === "email_campaign" ? "No email campaigns exist yet." : "No tracked links exist yet. Create them under Analytics."}</Notice>}
        {formError && <Notice tone="danger">{formError}</Notice>}
        {create.isError && <Notice tone="danger">{errorMessage(create.error)}</Notice>}
      </form>
    </Dialog>
  );
}
