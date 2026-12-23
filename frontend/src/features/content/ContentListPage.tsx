import { Sparkles } from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { errorMessage } from "../../api/client";
import type { ContentChannel, ContentFormat, ContentStatus, Product, QaStatus } from "../../api/types";
import { useSubmitKey } from "../../api/useSubmitKey";
import { Dialog } from "../../components/Dialog";
import { Badge, Button, Card, EmptyState, ErrorState, formatDate, Notice, PageHeader, SelectField, Skeleton, TextArea, TextField } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import { useProducts } from "../products/api";
import { useAgentRun, useContentList, useGenerate, type ContentFilters } from "./api";
import { canWriteContent, formatsForChannel, runCodeMessage, STATUS_LABEL, STATUS_TONE } from "./logic";

export const CHANNELS: ContentChannel[] = ["mastodon", "bluesky", "blog", "email", "generic"];
export const FORMATS: ContentFormat[] = ["post", "thread", "article", "newsletter"];
const STATUSES = Object.keys(STATUS_LABEL) as ContentStatus[];

function useProductNames() {
  const scope = useScope();
  const q = useProducts(scope, "active");
  const products: Product[] = useMemo(() => q.data?.pages.flatMap((p) => p.items) ?? [], [q.data]);
  return { products, query: q };
}

export function ContentListPage() {
  const scope = useScope();
  // Deep links from the home command bar: ?status=in_review filters, ?new=1&goal=... opens the generate dialog prefilled.
  const [params, setParams] = useSearchParams();
  const initialStatus = params.get("status") as ContentStatus | null;
  const [filters, setFilters] = useState<ContentFilters>({ product_id: "", status: initialStatus && STATUSES.includes(initialStatus) ? initialStatus : "", channel: "" });
  const [generating, setGenerating] = useState(() => params.get("new") === "1" && canWriteContent(scope.role));
  const [presetGoal] = useState(() => params.get("goal") ?? "");
  useEffect(() => {
    if (params.has("new") || params.has("goal")) {
      const next = new URLSearchParams(params);
      next.delete("new");
      next.delete("goal");
      setParams(next, { replace: true });
    }
  }, [params, setParams]);
  const { products } = useProductNames();
  const list = useContentList(scope, filters);
  const names = useMemo(() => new Map(products.map((p) => [p.id, p.name])), [products]);
  const items = list.data?.pages.flatMap((p) => p.items) ?? [];
  const set = <K extends keyof ContentFilters>(key: K, value: ContentFilters[K]) => setFilters((f) => ({ ...f, [key]: value }));
  const filtered = !!(filters.product_id || filters.status || filters.channel);

  return (
    <>
      <PageHeader
        title="Content Studio"
        description="Generate drafts grounded in product knowledge, review them, then schedule approved content."
        actions={canWriteContent(scope.role) ? <Button variant="primary" onClick={() => setGenerating(true)}><Sparkles size={16} /> Generate content</Button> : undefined}
      />
      <Card>
        <div className="filters">
          <SelectField label="Product" value={filters.product_id} onChange={(e) => set("product_id", e.target.value)}>
            <option value="">All products</option>
            {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </SelectField>
          <SelectField label="Status" value={filters.status} onChange={(e) => set("status", e.target.value as ContentStatus | "")}>
            <option value="">All statuses</option>
            {STATUSES.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
          </SelectField>
          <SelectField label="Channel" value={filters.channel} onChange={(e) => set("channel", e.target.value as ContentChannel | "")}>
            <option value="">All channels</option>
            {CHANNELS.map((c) => <option key={c} value={c}>{c}</option>)}
          </SelectField>
        </div>
        {list.isPending ? <Skeleton lines={5} label="Loading content" /> : list.isError ? (
          <ErrorState error={list.error} onRetry={() => void list.refetch()} title="Could not load content" />
        ) : items.length === 0 ? (
          filtered ? <EmptyState title="No content matches these filters">Clear a filter to see more.</EmptyState> : (
            <EmptyState title="No content yet" action={canWriteContent(scope.role) ? <Button variant="primary" onClick={() => setGenerating(true)}>Generate your first drafts</Button> : undefined}>
              Pick a product, a channel and a goal. Drafts appear here for human review. Add knowledge sources to the product first so claims can be checked against evidence.
            </EmptyState>
          )
        ) : (
          <>
            <div className="table-wrap">
              <table>
                <caption className="sr-only">Content items</caption>
                <thead><tr><th>Content</th><th>Product</th><th>Channel</th><th>Status</th><th>Quality</th><th>Updated</th></tr></thead>
                <tbody>
                  {items.map((c) => (
                    <tr key={c.id}>
                      <td>
                        <Link to={`/content/${c.id}`}><strong>{c.title || c.excerpt?.slice(0, 60) || "Untitled draft"}</strong></Link>
                        {c.title && c.excerpt && <div className="small muted clamp">{c.excerpt}</div>}
                      </td>
                      <td>{names.get(c.product_id) ?? "-"}</td>
                      <td>{c.channel} / {c.format}</td>
                      <td><Badge tone={STATUS_TONE[c.status]}>{STATUS_LABEL[c.status] ?? c.status}</Badge></td>
                      <td><QaBadge status={c.qa_status} /></td>
                      <td>{formatDate(c.updated_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {list.hasNextPage && <div className="more"><Button busy={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>Load more</Button></div>}
          </>
        )}
      </Card>
      {generating && <GenerateDialog products={products} presetGoal={presetGoal} onClose={() => setGenerating(false)} />}
    </>
  );
}

export function QaBadge({ status }: { status: QaStatus }) {
  return <Badge tone={status === "pass" ? "success" : status === "warn" ? "warning" : status === "pending" ? "neutral" : "danger"}>QA {status}</Badge>;
}

function GenerateDialog({ products, presetGoal = "", onClose }: { products: Product[]; presetGoal?: string; onClose: () => void }) {
  const scope = useScope();
  const key = useSubmitKey();
  const [chosenProduct, setProductId] = useState("");
  const productId = chosenProduct || (products[0]?.id ?? "");
  const [channel, setChannel] = useState<ContentChannel>("mastodon");
  const [format, setFormat] = useState<ContentFormat>("post");
  const [goal, setGoal] = useState(presetGoal);
  const [brief, setBrief] = useState("");
  const [count, setCount] = useState("3");
  const [runId, setRunId] = useState<string | null>(null);
  const run = useAgentRun(scope, runId);
  const gen = useGenerate(scope, productId);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!productId || !goal.trim()) return;
    gen.mutate(
      { body: { channel, format, goal: goal.trim(), brief: brief.trim() || undefined, count: Math.min(5, Math.max(1, Number(count) || 1)) }, key: key.get() },
      { onSuccess: (r) => { key.reset(); setRunId(r.run_id); } },
    );
  };

  const status = run.data?.status;
  const running = !!runId && (!status || status === "queued" || status === "running");
  return (
    <Dialog open title="Generate content" onClose={onClose}
      footer={runId ? <Button onClick={onClose}>{running ? "Close (continues in background)" : "Close"}</Button> : (
        <><Button onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" form="gen-form" busy={gen.isPending} disabled={products.length === 0}>Generate</Button></>
      )}>
      {runId ? (
        <div aria-live="polite" className="form">
          {running && <><Skeleton lines={2} label="Generating drafts" /><p>{status === "running" ? "Drafting and checking claims against your knowledge base..." : "Waiting to start..."}</p></>}
          {run.isError && <Notice tone="danger">{errorMessage(run.error)}</Notice>}
          {status === "succeeded" && (
            <Notice tone="success">
              {run.data!.asset_ids.length} draft{run.data!.asset_ids.length === 1 ? "" : "s"} ready for review.{" "}
              {run.data!.asset_ids.length === 1 ? <Link to={`/content/${run.data!.asset_ids[0]}`} onClick={onClose}>Open draft</Link> : <ul className="plain">{run.data!.asset_ids.map((id, i) => <li key={id}><Link to={`/content/${id}`} onClick={onClose}>Open draft {i + 1}</Link></li>)}</ul>}
            </Notice>
          )}
          {status === "failed" && <Notice tone="danger">Generation failed{run.data?.error_code ? ` (${run.data.error_code})` : ""}. Check AI provider settings and try again.</Notice>}
          {status === "blocked" && <Notice tone="warning">{runCodeMessage(run.data?.error_code)}</Notice>}
          {status === "cancelled" && <Notice tone="warning">Generation was cancelled.</Notice>}
        </div>
      ) : products.length === 0 ? (
        <EmptyState title="No active products">Create a product first, then add knowledge sources to it.</EmptyState>
      ) : (
        <form id="gen-form" className="form" onSubmit={submit}>
          <SelectField label="Product" value={productId} onChange={(e) => setProductId(e.target.value)} required>
            {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </SelectField>
          <div className="grid-2">
            <SelectField label="Channel" value={channel} onChange={(e) => { const c = e.target.value as ContentChannel; setChannel(c); if (!formatsForChannel(c).includes(format)) setFormat(formatsForChannel(c)[0]); }}>{CHANNELS.map((c) => <option key={c}>{c}</option>)}</SelectField>
            <SelectField label="Format" value={format} onChange={(e) => setFormat(e.target.value as ContentFormat)}>{formatsForChannel(channel).map((f) => <option key={f}>{f}</option>)}</SelectField>
          </div>
          <TextField label="Goal" required maxLength={500} value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="e.g. Announce the new reporting feature" />
          <TextArea label="Brief (optional)" rows={3} maxLength={4000} value={brief} onChange={(e) => setBrief(e.target.value)} hint="Angle, audience or points to include." />
          <TextField label="Number of drafts" type="number" min={1} max={5} value={count} onChange={(e) => setCount(e.target.value)} />
          {gen.isError && <Notice tone="danger">{errorMessage(gen.error)}</Notice>}
        </form>
      )}
    </Dialog>
  );
}
