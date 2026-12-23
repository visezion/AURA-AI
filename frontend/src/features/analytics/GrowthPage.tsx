import { useMemo, useState } from "react";
import type { GrowthMetric, GrowthRate, GrowthSummary } from "../../api/types";
import { Badge, Card, EmptyState, ErrorState, Notice, PageHeader, SelectField, Skeleton } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import { useProducts } from "../products/api";
import { rangeDays } from "./api";
import { useGrowthSummary } from "./growthApi";

const GROUPS: { key: GrowthMetric["group"]; title: string; hint?: string }[] = [
  { key: "acquisition", title: "Acquisition", hint: "Cookieless website analytics and tracked links." },
  { key: "funnel", title: "Prospects, leads and customers", hint: "Only stages AURA records are counted; the rest say how to start tracking." },
  { key: "revenue", title: "Revenue" },
  { key: "activity", title: "Marketing activity" },
  { key: "ai", title: "AI usage and agent runs" },
];

/** Value shown on a tile. Missing sources are never rendered as zero. */
export function metricText(m: GrowthMetric): string {
  if (m.status === "not_tracked") return "Not tracked";
  if (m.status === "unavailable" || m.value === null) return "Unavailable";
  if (m.unit === "usd") return `${m.certain === false ? "~" : ""}$${m.value.toFixed(4)}`;
  return new Intl.NumberFormat("en").format(m.value);
}

/** Rates exist only when both sides are real and the denominator is above zero. */
export function visibleRates(rates: GrowthRate[]): GrowthRate[] {
  return rates.filter((r) => r.status === "ok" && r.value !== null);
}

const percent = (value: number) => `${(value * 100).toFixed(1)}%`;

function periodText(m: GrowthMetric): string {
  if (m.basis === "snapshot") return "as of now";
  return m.period_from && m.period_to ? `${m.period_from} to ${m.period_to}` : "";
}

function MetricTile({ m, filtered }: { m: GrowthMetric; filtered: boolean }) {
  const missing = m.status !== "ok";
  return (
    <div className="stat growth-tile" data-status={m.status} data-metric={m.key}>
      <span className="stat-label">{m.label}</span>
      <span className={missing ? "stat-value muted" : "stat-value"}>
        {missing ? <Badge tone={m.status === "not_tracked" ? "neutral" : "warning"}>{metricText(m)}</Badge> : metricText(m)}
      </span>
      {m.status === "ok" && m.certain === false && <span className="muted small">Estimate, not exact</span>}
      {missing && m.how_to && <span className="small">{m.how_to}</span>}
      {m.note && <span className="muted small">{m.note}</span>}
      <span className="muted small">
        Source: {m.source}
        {periodText(m) && ` · ${periodText(m)}`}
        {filtered && m.scope === "workspace" && " · workspace-wide"}
      </span>
    </div>
  );
}

export function GrowthView({ data, filtered }: { data: GrowthSummary; filtered: boolean }) {
  const rates = visibleRates(data.rates);
  return (
    <>
      {GROUPS.map((group) => {
        const items = data.metrics.filter((m) => m.group === group.key);
        if (!items.length) return null;
        return (
          <Card key={group.key} title={group.title}>
            {group.hint && <p className="muted small">{group.hint}</p>}
            <div className="stats">{items.map((m) => <MetricTile key={m.key} m={m} filtered={filtered} />)}</div>
            {group.key === "funnel" && (
              rates.length > 0 ? (
                <dl className="kv" aria-label="Conversion rates">
                  {rates.map((r) => (<div key={r.key} style={{ display: "contents" }}><dt>{r.label}</dt><dd>{percent(r.value as number)} <span className="muted small">{r.note}</span></dd></div>))}
                </dl>
              ) : (
                <p className="muted small">Conversion rates appear once both sides of a ratio have recorded data and the base is above zero.</p>
              )
            )}
          </Card>
        );
      })}
      <Card title="Channel performance">
        {data.channels.length === 0 ? (
          <EmptyState title="No published posts in this period">Channel results come from posts published through AURA and the engagement counters each platform returned.</EmptyState>
        ) : (
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Channel performance</caption>
              <thead><tr><th>Channel</th><th className="num">Posts published</th><th className="num">With metrics</th><th className="num">Engagement</th><th className="num">Per post</th></tr></thead>
              <tbody>{data.channels.map((c) => (
                <tr key={c.channel}>
                  <td>{c.channel}</td><td className="num">{c.published}</td><td className="num">{c.observed}</td>
                  <td className="num">{c.engagement_total ?? "Unavailable"}</td><td className="num">{c.engagement_per_post ?? "Unavailable"}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </Card>
      {data.notes.map((n) => <Notice key={n}>{n}</Notice>)}
    </>
  );
}

export function GrowthPage() {
  const scope = useScope();
  const [days, setDays] = useState(30);
  const [product, setProduct] = useState("");
  const range = useMemo(() => rangeDays(days), [days]);
  const products = useProducts(scope, "active");
  const summary = useGrowthSummary(scope, product, range.from, range.to);
  const options = products.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <>
      <PageHeader title="Growth" description="Your acquisition funnel and business results, computed only from events AURA recorded. Anything not recorded says so instead of showing zero." />
      <Card>
        <div className="filters">
          <SelectField label="Product" value={product} onChange={(e) => setProduct(e.target.value)}>
            <option value="">All products</option>
            {options.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </SelectField>
          <SelectField label="Date range" value={String(days)} onChange={(e) => setDays(Number(e.target.value))}>
            <option value="7">Last 7 days</option><option value="30">Last 30 days</option><option value="90">Last 90 days</option>
          </SelectField>
        </div>
      </Card>
      {summary.isPending ? <Skeleton lines={6} label="Loading growth summary" /> : summary.isError ? <ErrorState error={summary.error} onRetry={() => void summary.refetch()} title="Could not load the growth summary" /> : <GrowthView data={summary.data} filtered={product !== ""} />}
    </>
  );
}
