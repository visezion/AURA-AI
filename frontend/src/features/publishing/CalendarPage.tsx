import { ChevronLeft, ChevronRight, ExternalLink } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import type { Publication } from "../../api/types";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, EmptyState, ErrorState, formatDate, Notice, PageHeader, Skeleton } from "../../components/ui";
import { useScope, useTenancy } from "../../tenancy/TenancyProvider";
import { useContentList } from "../content/api";
import { canWriteContent } from "../content/logic";
import { safeHttpUrl } from "../knowledge/api";
import { PUB_TONE, useCancelPublication, useChannels, usePublications } from "./api";
import { monthGrid, pubDate, startOfWeek, weekDays, addDays, dayKey } from "./calendar";

type View = "week" | "month";

export function CalendarPage() {
  const scope = useScope();
  const { isAdmin } = useTenancy();
  const toast = useToast();
  const [view, setView] = useState<View>("week");
  const [anchor, setAnchor] = useState(() => new Date());
  const days = useMemo(() => (view === "week" ? weekDays(anchor) : monthGrid(anchor)), [view, anchor]);
  const from = days[0];
  const to = addDays(days[days.length - 1], 1);
  const pubs = usePublications(scope, { from: from.toISOString(), to: to.toISOString() });
  const channels = useChannels(scope);
  const content = useContentList(scope, { product_id: "", status: "", channel: "" });
  const cancel = useCancelPublication(scope);
  const [cancelling, setCancelling] = useState<Publication | null>(null);

  const titles = useMemo(() => new Map((content.data?.pages.flatMap((p) => p.items) ?? []).map((c) => [c.id, c.title || c.excerpt?.slice(0, 40) || "Untitled draft"])), [content.data]);
  const channelNames = useMemo(() => new Map((channels.data ?? []).map((c) => [c.id, c.display_name || c.account_handle || c.provider])), [channels.data]);
  const titleOf = (p: Publication) => titles.get(p.content_id) ?? "Content item";
  const byDay = useMemo(() => {
    const map = new Map<string, Publication[]>();
    for (const p of pubs.data ?? []) {
      const d = pubDate(p);
      if (!d) continue;
      const k = dayKey(d);
      map.set(k, [...(map.get(k) ?? []), p]);
    }
    return map;
  }, [pubs.data]);
  const sorted = useMemo(() => [...(pubs.data ?? [])].sort((a, b) => (pubDate(a)?.getTime() ?? 0) - (pubDate(b)?.getTime() ?? 0)), [pubs.data]);

  const step = (dir: -1 | 1) => setAnchor((a) => (view === "week" ? addDays(a, 7 * dir) : new Date(a.getFullYear(), a.getMonth() + dir, 1)));
  const heading = view === "week" ? `${startOfWeek(anchor).toLocaleDateString(undefined, { month: "short", day: "numeric" })} - ${addDays(startOfWeek(anchor), 6).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}` : anchor.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  const month = anchor.getMonth();
  const today = dayKey(new Date());

  return (
    <>
      <PageHeader title="Publishing Calendar" description="Scheduled and published posts. Times are shown in your local time zone." />
      <Card>
        <div className="row cal-bar">
          <Button aria-label={`Previous ${view}`} onClick={() => step(-1)}><ChevronLeft size={16} /></Button>
          <strong className="cal-heading" aria-live="polite">{heading}</strong>
          <Button aria-label={`Next ${view}`} onClick={() => step(1)}><ChevronRight size={16} /></Button>
          <Button onClick={() => setAnchor(new Date())}>Today</Button>
          <div className="seg" role="group" aria-label="Calendar view">
            {(["week", "month"] as const).map((v) => <button key={v} type="button" className={view === v ? "on" : ""} aria-pressed={view === v} onClick={() => setView(v)}>{v === "week" ? "Week" : "Month"}</button>)}
          </div>
        </div>
        {pubs.isPending ? <Skeleton lines={6} label="Loading calendar" /> : pubs.isError ? <ErrorState error={pubs.error} onRetry={() => void pubs.refetch()} title="Could not load publications" /> : (
          <>
            <div className={`cal cal-${view}`} role="grid" aria-label={heading}>
              {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => <div key={d} className="cal-dow" role="columnheader">{d}</div>)}
              {days.map((d) => {
                const items = byDay.get(dayKey(d)) ?? [];
                return (
                  <div key={dayKey(d)} role="gridcell" className={`cal-cell${view === "month" && d.getMonth() !== month ? " out" : ""}${dayKey(d) === today ? " today" : ""}`}>
                    <span className="cal-date">{d.getDate()}</span>
                    {items.map((p) => (
                      <Link key={p.id} to={`/content/${p.content_id}`} className={`cal-chip chip-${PUB_TONE[p.status]}`} title={`${titleOf(p)} - ${p.status}`}>
                        {pubDate(p)?.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })} {titleOf(p)}<span className="sr-only"> ({p.status})</span>
                      </Link>
                    ))}
                  </div>
                );
              })}
            </div>
            {sorted.length === 0 ? (
              <EmptyState title="Nothing scheduled in this period">Approve a draft in <Link to="/content">Content Studio</Link> and use Schedule to add it here. Channels are connected under <Link to="/settings/channels">Settings</Link>.</EmptyState>
            ) : (
              <div className="table-wrap">
                <h2 className="agenda-title">Agenda</h2>
                <table>
                  <caption className="sr-only">Publications in this period</caption>
                  <thead><tr><th>When</th><th>Content</th><th>Channel</th><th>Status</th><th>Metrics</th><th><span className="sr-only">Actions</span></th></tr></thead>
                  <tbody>
                    {sorted.map((p) => (
                      <tr key={p.id}>
                        <td>{formatDate(p.published_at ?? p.scheduled_at)}</td>
                        <td><Link to={`/content/${p.content_id}`}>{titleOf(p)}</Link></td>
                        <td>{channelNames.get(p.channel_id) ?? "-"}</td>
                        <td><Badge tone={PUB_TONE[p.status]}>{p.status}</Badge>{p.error_code && <div className="small muted">{p.error_code}</div>}</td>
                        <td>{p.metrics ? <span className="small">{p.metrics.likes} likes, {p.metrics.reposts} reposts, {p.metrics.replies} replies<br /><span className="muted">as of {formatDate(p.metrics.collected_at)}</span></span> : <span className="muted small">{p.status === "published" ? "Not collected yet" : "-"}</span>}</td>
                        <td>
                          <div className="row-actions">
                            {safeHttpUrl(p.external_url) && <a className="btn btn-secondary" href={safeHttpUrl(p.external_url)!} target="_blank" rel="noopener noreferrer"><ExternalLink size={14} /> View post</a>}
                            {p.status === "scheduled" && canWriteContent(scope.role) && (isAdmin || scope.role === "operator") && <Button variant="danger" onClick={() => setCancelling(p)}>Cancel</Button>}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
        <Legend />
      </Card>
      {channels.data && channels.data.some((c) => c.status === "needs_reauth") && <Notice tone="warning">A channel needs to be reconnected. <Link to="/settings/channels">Manage channels</Link></Notice>}
      <ConfirmDialog open={!!cancelling} title="Cancel scheduled publication?" confirmLabel="Cancel publication" danger busy={cancel.isPending} error={cancel.error}
        onConfirm={() => cancelling && cancel.mutate(cancelling.id, { onSuccess: () => { setCancelling(null); toast.success("Publication cancelled."); } })}
        onClose={() => { cancel.reset(); setCancelling(null); }}>
        This post will not be sent. The content stays approved and can be scheduled again.
      </ConfirmDialog>
    </>
  );
}

function Legend() {
  return (
    <p className="small muted legend">
      {(["scheduled", "publishing", "published", "failed", "blocked", "cancelled"] as const).map((s) => <span key={s} className="legend-item"><Badge tone={PUB_TONE[s]}>{s}</Badge></span>)}
    </p>
  );
}
