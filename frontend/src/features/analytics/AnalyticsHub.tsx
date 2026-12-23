import { Plus } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import { errorMessage } from "../../api/client";
import { useSubmitKey } from "../../api/useSubmitKey";
import { BarList, BarSeries } from "../../components/charts";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { CopyBox, CopyButton } from "../../components/CopyButton";
import { Dialog } from "../../components/Dialog";
import { Tabs } from "../../components/Tabs";
import { TagInput } from "../../components/TagInput";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, EmptyState, ErrorState, formatDate, Notice, PageHeader, SelectField, Skeleton, TextField } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import { canWriteContent } from "../content/logic";
import { useProducts } from "../products/api";
import { PostsPanel } from "../publishing/AnalyticsPage";
import { rangeDays, useInsights, useLinkMutations, useLinkStats, useSiteMutations, useSiteSummary, useSites, useTrackedLinks, type Ranked, type Site, type TrackedLink } from "./api";

type TabKey = "sites" | "links" | "insights" | "posts";

export function AnalyticsHub() {
  const [tab, setTab] = useState<TabKey>("sites");
  return (
    <>
      <PageHeader title="Analytics" description="First-party, cookie-free website analytics, tracked links and honest insights. Only observed data is shown." />
      <Tabs label="Analytics sections" idPrefix="analytics" value={tab} onChange={setTab} tabs={[{ key: "sites", label: "Websites" }, { key: "links", label: "Tracked links" }, { key: "insights", label: "Insights" }, { key: "posts", label: "Social posts" }]}>
        {tab === "sites" && <SitesTab />}
        {tab === "links" && <LinksTab />}
        {tab === "insights" && <InsightsTab />}
        {tab === "posts" && <PostsPanel />}
      </Tabs>
    </>
  );
}

const toBars = (items: Ranked[]) => items.map((i) => ({ label: i.key, value: i.count }));

/* ------------------------------------------------------------------ sites */
function SitesTab() {
  const scope = useScope();
  const toast = useToast();
  const canWrite = canWriteContent(scope.role);
  const sites = useSites(scope);
  const m = useSiteMutations(scope);
  const [selected, setSelected] = useState("");
  const [editing, setEditing] = useState<Site | "new" | null>(null);
  const [deleting, setDeleting] = useState<Site | null>(null);
  const [days, setDays] = useState(30);
  const range = useMemo(() => rangeDays(days), [days]);
  const site = sites.data?.find((s) => s.id === selected) ?? sites.data?.[0];
  const summary = useSiteSummary(scope, site?.id ?? "", range.from, range.to);

  if (sites.isPending) return <Skeleton lines={5} label="Loading sites" />;
  if (sites.isError) return <ErrorState error={sites.error} onRetry={() => void sites.refetch()} title="Could not load sites" />;
  if (!site) {
    return (
      <Card>
        <EmptyState title="No tracked websites yet" action={canWrite ? <Button variant="primary" onClick={() => setEditing("new")}>Add a website</Button> : undefined}>
          Add your website to get a small tracking snippet. It sets no cookies, stores no IP addresses and honors Do Not Track. Pageviews appear here within the hour.
        </EmptyState>
        {editing && <SiteDialog onClose={() => setEditing(null)} />}
      </Card>
    );
  }
  const d = summary.data;
  return (
    <>
      <Card title="Website" actions={canWrite ? <Button variant="primary" onClick={() => setEditing("new")}><Plus size={16} aria-hidden="true" /> Add website</Button> : undefined}>
        <div className="filters">
          <SelectField label="Website" value={site.id} onChange={(e) => setSelected(e.target.value)}>
            {sites.data.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </SelectField>
          <SelectField label="Date range" value={String(days)} onChange={(e) => setDays(Number(e.target.value))}>
            <option value="7">Last 7 days</option><option value="30">Last 30 days</option><option value="90">Last 90 days</option>
          </SelectField>
        </div>
        <dl className="kv">
          <dt>Status</dt><dd><Badge tone={site.status === "active" ? "success" : "warning"}>{site.status}</Badge></dd>
          <dt>Domains</dt><dd>{site.domains.join(", ")}</dd>
          <dt>Retention</dt><dd>Raw events are deleted after {site.retention_days} days; daily totals are kept.</dd>
          <dt>Data through</dt><dd>{site.data_through ? formatDate(site.data_through) : "No data received yet"}</dd>
        </dl>
        <CopyBox label="Tracking snippet" value={site.snippet} multiline />
        <p className="small muted">Paste the snippet into the head of every page on the listed domains. Events from other domains are dropped.</p>
        {canWrite && (
          <div className="row-actions">
            <Button onClick={() => setEditing(site)}>Edit website</Button>
            <Button onClick={() => m.update.mutate({ site, changes: { status: site.status === "active" ? "paused" : "active" } }, { onSuccess: () => toast.success(site.status === "active" ? "Tracking paused." : "Tracking resumed."), onError: (e) => toast.error(errorMessage(e)) })}>{site.status === "active" ? "Pause tracking" : "Resume tracking"}</Button>
            <Button variant="danger" onClick={() => setDeleting(site)}>Delete website</Button>
          </div>
        )}
      </Card>
      {summary.isPending ? <Skeleton lines={5} label="Loading summary" /> : summary.isError ? <ErrorState error={summary.error} onRetry={() => void summary.refetch()} title="Could not load the summary" /> : d && (
        <>
          <div className="stats">
            <div className="stat"><span className="stat-label">Pageviews</span><span className="stat-value">{d.totals.pageviews.toLocaleString()}</span></div>
            <div className="stat"><span className="stat-label">Visitors</span><span className="stat-value">{d.totals.visitors.toLocaleString()}</span><span className="muted small">Sum of daily unique visitors</span></div>
            <div className="stat"><span className="stat-label">Custom events</span><span className="stat-value">{d.totals.events.toLocaleString()}</span></div>
            <div className="stat"><span className="stat-label">Dropped events</span><span className="stat-value">{d.totals.dropped_events.toLocaleString()}</span><span className="muted small">DNT, bots or quota</span></div>
          </div>
          {d.totals.pageviews === 0 && d.totals.events === 0 && <Notice tone="info">No traffic has been recorded in this range. Check that the snippet is installed on a listed domain; totals refresh hourly.</Notice>}
          <Card title="Pageviews per day"><BarSeries title={`Pageviews, ${d.from} to ${d.to}`} valueLabel="pageviews" points={d.timeseries.map((p) => ({ label: p.day, value: p.pageviews }))} /></Card>
          <div className="admin-grid">
            <RankCard title="Top pages" items={d.top_pages} />
            <RankCard title="Top referrers" items={d.referrers} />
            <RankCard title="UTM sources" items={d.utm_sources} />
            <RankCard title="UTM campaigns" items={d.utm_campaigns} />
          </div>
          <ul className="small muted">{d.notes.map((n) => <li key={n}>{n}</li>)}</ul>
        </>
      )}
      {editing && <SiteDialog site={editing === "new" ? undefined : editing} onClose={() => setEditing(null)} />}
      {deleting && (
        <ConfirmDialog open title="Delete website" confirmLabel="Delete website" danger busy={m.remove.isPending} error={m.remove.error} onClose={() => { setDeleting(null); m.remove.reset(); }}
          onConfirm={() => m.remove.mutate(deleting.id, { onSuccess: () => { toast.success("Website deleted."); setDeleting(null); setSelected(""); } })}>
          <p>Delete <strong>{deleting.name}</strong> and all of its events and daily totals? This cannot be undone. Remove the snippet from your pages too.</p>
        </ConfirmDialog>
      )}
    </>
  );
}

function RankCard({ title, items }: { title: string; items: Ranked[] }) {
  return (
    <Card title={title}>
      {items.length === 0 ? <p className="muted">Nothing recorded in this range.</p> : <BarList caption={title} data={toBars(items)} />}
    </Card>
  );
}

function SiteDialog({ site, onClose }: { site?: Site; onClose: () => void }) {
  const scope = useScope();
  const key = useSubmitKey();
  const m = useSiteMutations(scope);
  const products = useProducts(scope, "active");
  const productList = products.data?.pages.flatMap((p) => p.items) ?? [];
  const [name, setName] = useState(site?.name ?? "");
  const [domains, setDomains] = useState<string[]>(site?.domains ?? []);
  const [props, setProps] = useState<string[]>(site?.props_allowlist ?? []);
  const [retention, setRetention] = useState(String(site?.retention_days ?? 90));
  const [productId, setProductId] = useState(site?.product_id ?? "");
  const [problem, setProblem] = useState<string | null>(null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const r = Number(retention);
    if (!name.trim()) return setProblem("Enter a name.");
    if (domains.length === 0) return setProblem("Add at least one domain, for example example.com or *.example.com.");
    if (!Number.isInteger(r) || r < 7 || r > 730) return setProblem("Retention must be 7 to 730 days.");
    if (props.some((p) => !/^[a-z0-9_]{1,32}$/.test(p))) return setProblem("Property names may only use lowercase letters, digits and underscores (up to 32).");
    setProblem(null);
    if (site) m.update.mutate({ site, changes: { name: name.trim(), domains, props_allowlist: props, retention_days: r } }, { onSuccess: onClose });
    else m.create.mutate({ body: { name: name.trim(), domains, props_allowlist: props, retention_days: r, product_id: productId || undefined }, key: key.get() }, { onSuccess: () => { key.reset(); onClose(); } });
  };
  const err = m.create.error ?? m.update.error;
  return (
    <Dialog open title={site ? "Edit website" : "Add website"} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" form="site-form" busy={m.create.isPending || m.update.isPending}>Save</Button></>}>
      <form id="site-form" className="form" onSubmit={submit} noValidate>
        <TextField label="Name" required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
        <TagInput label="Domains" value={domains} onChange={setDomains} placeholder="example.com" hint="Exact hosts like example.com, or *.example.com for subdomains only." />
        {!site && <SelectField label="Product (optional)" value={productId} onChange={(e) => setProductId(e.target.value)}><option value="">None</option>{productList.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</SelectField>}
        <TagInput label="Allowed event properties" value={props} onChange={setProps} placeholder="plan" hint="Custom events may carry only these small properties. Leave empty to store none." />
        <TextField label="Retention (days)" type="number" min={7} max={730} value={retention} onChange={(e) => setRetention(e.target.value)} hint="Raw events older than this are purged. Daily totals are kept." />
        {problem && <Notice tone="danger">{problem}</Notice>}
        {err ? <Notice tone="danger">{errorMessage(err)}</Notice> : null}
      </form>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ links */
function LinksTab() {
  const scope = useScope();
  const toast = useToast();
  const canWrite = canWriteContent(scope.role);
  const links = useTrackedLinks(scope);
  const m = useLinkMutations(scope);
  const [creating, setCreating] = useState(false);
  const [statsFor, setStatsFor] = useState<TrackedLink | null>(null);
  const [deleting, setDeleting] = useState<TrackedLink | null>(null);
  return (
    <Card title="Tracked links" actions={canWrite ? <Button variant="primary" onClick={() => setCreating(true)}><Plus size={16} aria-hidden="true" /> New tracked link</Button> : undefined}>
      <p className="muted">A short link that redirects to your page with UTM parameters added, and counts clicks (bots excluded, Do Not Track visitors counted anonymously). Share the short URL in posts and emails.</p>
      {links.isPending ? <Skeleton lines={3} label="Loading links" /> : links.isError ? <ErrorState error={links.error} onRetry={() => void links.refetch()} title="Could not load links" /> : links.data.length === 0 ? (
        <EmptyState title="No tracked links yet" action={canWrite ? <Button variant="primary" onClick={() => setCreating(true)}>Create a tracked link</Button> : undefined}>Create one to see which posts and emails send visitors to your site.</EmptyState>
      ) : (
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Tracked links</caption>
            <thead><tr><th>Link</th><th>Short URL</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {links.data.map((l) => (
                <tr key={l.id}>
                  <td><strong>{l.label || l.slug}</strong><div className="small muted clamp">{l.destination_url}</div></td>
                  <td><code>{l.short_url}</code> <CopyButton value={l.short_url} label="Copy short URL" /></td>
                  <td><Badge tone={l.status === "active" ? "success" : "neutral"}>{l.status}</Badge></td>
                  <td>
                    <div className="row-actions">
                      <Button onClick={() => setStatsFor(l)} aria-label={`Stats for ${l.label || l.slug}`}>Stats</Button>
                      {canWrite && <Button onClick={() => m.update.mutate({ link: l, status: l.status === "active" ? "archived" : "active" }, { onError: (e) => toast.error(errorMessage(e)), onSuccess: () => toast.success(l.status === "active" ? "Link archived." : "Link restored.") })} aria-label={`${l.status === "active" ? "Archive" : "Restore"} ${l.label || l.slug}`}>{l.status === "active" ? "Archive" : "Restore"}</Button>}
                      {canWrite && <Button variant="danger" onClick={() => setDeleting(l)} aria-label={`Delete ${l.label || l.slug}`}>Delete</Button>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {links.hasNextPage && <div className="more"><Button busy={links.isFetchingNextPage} onClick={() => void links.fetchNextPage()}>Load more</Button></div>}
      {creating && <LinkDialog onClose={() => setCreating(false)} />}
      {statsFor && <LinkStatsDialog link={statsFor} onClose={() => setStatsFor(null)} />}
      {deleting && (
        <ConfirmDialog open title="Delete tracked link" confirmLabel="Delete" danger busy={m.remove.isPending} error={m.remove.error} onClose={() => { setDeleting(null); m.remove.reset(); }}
          onConfirm={() => m.remove.mutate(deleting.id, { onSuccess: () => { toast.success("Link deleted."); setDeleting(null); } })}>
          <p>Deleting <strong>{deleting.short_url}</strong> removes its click history, and anyone who follows the short URL will get an error. Archive it instead to keep the history.</p>
        </ConfirmDialog>
      )}
    </Card>
  );
}

function LinkDialog({ onClose }: { onClose: () => void }) {
  const scope = useScope();
  const key = useSubmitKey();
  const m = useLinkMutations(scope);
  const [dest, setDest] = useState("");
  const [label, setLabel] = useState("");
  const [utm, setUtm] = useState({ utm_source: "", utm_medium: "", utm_campaign: "", utm_content: "", utm_term: "" });
  const [problem, setProblem] = useState<string | null>(null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!/^https?:\/\/[^\s/@]+(\/|$)/i.test(dest.trim())) return setProblem("Enter a full http(s) address without credentials, for example https://example.com/pricing.");
    setProblem(null);
    const body = { destination_url: dest.trim(), label: label.trim() || undefined, ...Object.fromEntries(Object.entries(utm).filter(([, v]) => v.trim()).map(([k, v]) => [k, v.trim()])) };
    m.create.mutate({ body, key: key.get() }, { onSuccess: () => { key.reset(); onClose(); } });
  };
  return (
    <Dialog open title="New tracked link" onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" form="link-form" busy={m.create.isPending}>Create link</Button></>}>
      <form id="link-form" className="form" onSubmit={submit} noValidate>
        <TextField label="Destination URL" required maxLength={2000} value={dest} onChange={(e) => setDest(e.target.value)} placeholder="https://example.com/pricing" />
        <TextField label="Label (optional)" maxLength={200} value={label} onChange={(e) => setLabel(e.target.value)} />
        <div className="grid-2">
          <TextField label="utm_source" value={utm.utm_source} onChange={(e) => setUtm({ ...utm, utm_source: e.target.value })} hint="Use lowercase channel names such as mastodon or bluesky." />
          <TextField label="utm_medium" value={utm.utm_medium} onChange={(e) => setUtm({ ...utm, utm_medium: e.target.value })} />
          <TextField label="utm_campaign" value={utm.utm_campaign} onChange={(e) => setUtm({ ...utm, utm_campaign: e.target.value })} />
          <TextField label="utm_content" value={utm.utm_content} onChange={(e) => setUtm({ ...utm, utm_content: e.target.value })} />
        </div>
        <TextField label="utm_term" value={utm.utm_term} onChange={(e) => setUtm({ ...utm, utm_term: e.target.value })} />
        {problem && <Notice tone="danger">{problem}</Notice>}
        {m.create.isError && <Notice tone="danger">{errorMessage(m.create.error)}</Notice>}
      </form>
    </Dialog>
  );
}

function LinkStatsDialog({ link, onClose }: { link: TrackedLink; onClose: () => void }) {
  const scope = useScope();
  const range = useMemo(() => rangeDays(30), []);
  const q = useLinkStats(scope, link.id, range.from, range.to);
  return (
    <Dialog open title={`Stats: ${link.label || link.slug}`} onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
      {q.isPending ? <Skeleton lines={3} label="Loading stats" /> : q.isError ? <ErrorState error={q.error} onRetry={() => void q.refetch()} title="Could not load stats" /> : (
        <div className="form">
          <p>Last 30 days: <strong>{q.data.totals.clicks.toLocaleString()}</strong> clicks, <strong>{q.data.totals.visits.toLocaleString()}</strong> visits to your site.</p>
          <BarSeries title="Clicks per day" valueLabel="clicks" points={q.data.timeseries.map((p) => ({ label: p.day, value: p.clicks }))} />
          {q.data.referrers.length > 0 && <div><h3>Referrers</h3><BarList caption="Referrers" data={toBars(q.data.referrers)} /></div>}
          <ul className="small muted">{q.data.notes.map((n) => <li key={n}>{n}</li>)}</ul>
        </div>
      )}
    </Dialog>
  );
}

/* ------------------------------------------------------------------ insights */
function InsightsTab() {
  const scope = useScope();
  const [productId, setProductId] = useState("");
  const products = useProducts(scope, "active");
  const productList = products.data?.pages.flatMap((p) => p.items) ?? [];
  const q = useInsights(scope, productId);
  return (
    <Card title="Insights">
      <p className="muted">Each statement is computed from observed numbers and shown with them. When there is not enough data, it says so instead of guessing.</p>
      <div className="filters">
        <SelectField label="Product" value={productId} onChange={(e) => setProductId(e.target.value)}>
          <option value="">All products</option>
          {productList.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </SelectField>
      </div>
      {q.isPending ? <Skeleton lines={4} label="Loading insights" /> : q.isError ? <ErrorState error={q.error} onRetry={() => void q.refetch()} title="Could not load insights" /> : (
        <>
          <p className="small muted">Window: since {formatDate(q.data.since)}. Generated {formatDate(q.data.generated_at)}.</p>
          {q.data.insights.length === 0 ? <EmptyState title="No insights yet">Publish posts, share tracked links and install the site snippet. Insights need enough observed engagement, clicks and visits to compare channels.</EmptyState> : (
            <div className="finding-list">
              {q.data.insights.map((i) => (
                <article key={i.id} className="finding" aria-label={i.kind.replace(/_/g, " ")}>
                  <div className="row"><h3>{i.kind.replace(/_/g, " ")}</h3><Badge tone={i.status === "ok" ? "success" : "warning"}>{i.status === "ok" ? "Based on data" : "Insufficient data"}</Badge></div>
                  <p style={{ margin: 0 }}>{i.status === "ok" ? i.statement : <>Insufficient data. {i.statement}</>}</p>
                  {Object.keys(i.numbers).length > 0 && <details open={i.status === "ok"}><summary className="small">Numbers behind this</summary><pre className="small" tabIndex={0}>{JSON.stringify(i.numbers, null, 2)}</pre></details>}
                  {i.status !== "ok" && Object.keys(i.required).length > 0 && <p className="small muted">Needed: {Object.entries(i.required).map(([k, v]) => `${v} ${k.replace(/_/g, " ")}`).join(", ")}.</p>}
                </article>
              ))}
            </div>
          )}
          {q.data.channels.length > 0 && (
            <div className="table-wrap">
              <table>
                <caption>Channels</caption>
                <thead><tr><th>Channel</th><th className="num">Published</th><th className="num">With metrics</th><th className="num">Engagement per post</th><th className="num">Link clicks</th><th className="num">Site visits</th></tr></thead>
                <tbody>{q.data.channels.map((c) => <tr key={c.channel}><td>{c.channel}</td><td className="num">{c.published_publications}</td><td className="num">{c.observed_publications}</td><td className="num">{c.engagement_per_post ?? "-"}</td><td className="num">{c.link_clicks}</td><td className="num">{c.site_visits}</td></tr>)}</tbody>
              </table>
            </div>
          )}
          <ul className="small muted">{q.data.notes.map((n) => <li key={n}>{n}</li>)}</ul>
        </>
      )}
    </Card>
  );
}
