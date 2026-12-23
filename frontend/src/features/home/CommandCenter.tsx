import { useQueries, useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { api, tenantPath, workspacePath } from "../../api/client";
import type { AiPolicy, ContentPage, Member, ProductPage, Publication, Workspace } from "../../api/types";
import { Badge, Card, formatDate, Skeleton } from "../../components/ui";
import { useScope, useTenancy } from "../../tenancy/TenancyProvider";
import { analyticsKeys, rangeDays, useSites, type SiteSummary } from "../analytics/api";
import { ApprovalsCard } from "./ApprovalsCard";
import { canWriteContent } from "../content/logic";
import { InboxCard } from "../social/InboxCard";
import { RecentRunsCard } from "../oversight/AgentRuns";
import { CoreDashboard } from "./CoreDashboard";
import { useAutopilot } from "./autopilot";

function Stat({ label, to, query, render, hint }: { label: string; to: string; query: { isPending: boolean; isError: boolean; data: unknown }; render: (data: never) => ReactNode; hint?: string }) {
  return (
    <Link to={to} className="stat">
      <span className="stat-label">{label}</span>
      {query.isPending ? <Skeleton lines={1} label={`Loading ${label}`} /> : query.isError ? <span className="stat-value muted" title="Could not load">Unavailable</span> : <span className="stat-value">{render(query.data as never)}</span>}
      {hint && <span className="muted small">{hint}</span>}
    </Link>
  );
}

/** Calm "mission control": everything below is derived from the queries this page already makes. */
export function CommandCenter() {
  const scope = useScope();
  const { isAdmin } = useTenancy();
  const products = useQuery({ queryKey: ["products", scope.tenantId, scope.workspaceId, "count"], queryFn: ({ signal }) => api<ProductPage>("GET", workspacePath(scope.tenantId, scope.workspaceId, "/products"), { signal, query: { status: "active", limit: 100 } }) });
  const workspaces = useQuery({ queryKey: ["workspaces", scope.tenantId], queryFn: ({ signal }) => api<Workspace[]>("GET", tenantPath(scope.tenantId, "/workspaces"), { signal }) });
  const members = useQuery({ queryKey: ["members", scope.tenantId], queryFn: ({ signal }) => api<Member[]>("GET", tenantPath(scope.tenantId, "/members"), { signal }), enabled: isAdmin });
  const policy = useQuery({ queryKey: ["ai-policy", scope.tenantId], queryFn: ({ signal }) => api<AiPolicy>("GET", tenantPath(scope.tenantId, "/ai-policy"), { signal }), enabled: isAdmin });
  const review = useQuery({ queryKey: ["content", scope.tenantId, scope.workspaceId, "count", "in_review"], queryFn: ({ signal }) => api<ContentPage>("GET", workspacePath(scope.tenantId, scope.workspaceId, "/content"), { signal, query: { status: "in_review", limit: 100 } }) });
  const upcoming = useQuery({
    queryKey: ["publications", scope.tenantId, scope.workspaceId, "upcoming"],
    queryFn: ({ signal }) => api<Publication[]>("GET", workspacePath(scope.tenantId, scope.workspaceId, "/publications"), { signal, query: { from: new Date().toISOString(), status: "scheduled" } }),
  });
  const campaigns = useQuery({ queryKey: ["campaigns", scope.tenantId, scope.workspaceId, "count", "active"], queryFn: ({ signal }) => api<{ items: unknown[] }>("GET", workspacePath(scope.tenantId, scope.workspaceId, "/campaigns"), { signal, query: { status: "active", limit: 100 } }) });
  const newLeads = useQuery({ queryKey: ["leads", scope.tenantId, scope.workspaceId, "count", "new"], queryFn: ({ signal }) => api<{ items: unknown[] }>("GET", workspacePath(scope.tenantId, scope.workspaceId, "/leads"), { signal, query: { stage: "new", limit: 100 } }) });
  const sites = useSites(scope);
  const week = rangeDays(7);
  const summaries = useQueries({
    queries: (sites.data ?? []).slice(0, 5).map((site) => ({
      queryKey: analyticsKeys.summary(scope, site.id, week.from, week.to),
      queryFn: ({ signal }: { signal: AbortSignal }) => api<SiteSummary>("GET", workspacePath(scope.tenantId, scope.workspaceId, `/analytics/sites/${encodeURIComponent(site.id)}/summary`), { signal, query: { from: week.from, to: week.to } }),
    })),
  });
  const pageviews = { isPending: summaries.some((q) => q.isPending), isError: summaries.some((q) => q.isError), data: summaries.reduce((sum, q) => sum + (q.data?.totals.pageviews ?? 0), 0) };

  const restricted = <span className="stat-value muted">Admins only</span>;
  const autopilot = useAutopilot();
  const nextPosts = (upcoming.data ?? []).slice().sort((a, b) => (a.scheduled_at ?? "").localeCompare(b.scheduled_at ?? "")).slice(0, 5);

  return (
    <>
      <CoreDashboard />
      {autopilot.state === "stopped" && (
        <div className="notice notice-danger" role="alert">
          Emergency stop active: {autopilot.capabilities.join(", ")}. <Link to="/settings/emergency">Manage</Link>
        </div>
      )}
      <h2 className="mc-section" id="details">Workspace details</h2>
      <div className="mc-grid">
        <ApprovalsCard review={review} />
        <Card title="Upcoming posts" className="wide" actions={<Link to="/calendar" className="small">Open calendar</Link>}>
          {upcoming.isPending ? <Skeleton lines={3} label="Loading upcoming posts" /> : upcoming.isError ? <p className="muted">Unavailable right now.</p> : nextPosts.length === 0 ? <p className="muted">No posts are scheduled. Approved content can be scheduled from the calendar.</p> : (
            <ol className="timeline" aria-label="Next scheduled posts">
              {nextPosts.map((p) => (
                <li key={p.id}><time dateTime={p.scheduled_at ?? undefined}>{formatDate(p.scheduled_at)}</time><Link to={`/content/${p.content_id}`} className="small">Open content</Link></li>
              ))}
            </ol>
          )}
        </Card>
        <InboxCard products={(products.data?.items ?? []).map((p) => ({ id: p.id, name: p.name }))} canWrite={canWriteContent(scope.role)} />
        <Card title="Recent agent runs" className="wide">
          <RecentRunsCard />
        </Card>
      </div>
      <h2 className="mc-section">At a glance</h2>
      <div className="stats">
        <Stat label="Active products" to="/products" query={products} render={(d: ProductPage) => (d.next_cursor ? `${d.items.length}+` : d.items.length)} />
        <Stat label="Content awaiting review" to="/content" query={review} render={(d: ContentPage) => (d.next_cursor ? `${d.items.length}+` : d.items.length)} />
        <Stat label="Active campaigns" to="/campaigns" query={campaigns} render={(d: { items: unknown[] }) => (d.items.length >= 100 ? "100+" : d.items.length)} />
        <Stat label="New leads" to="/leads" query={newLeads} render={(d: { items: unknown[] }) => (d.items.length >= 100 ? "100+" : d.items.length)} hint="In the New stage" />
        {sites.isSuccess && sites.data.length > 0 && <Stat label="Pageviews, last 7 days" to="/analytics" query={pageviews} render={(d: number) => d.toLocaleString()} hint={`Across ${Math.min(5, sites.data.length)} tracked website${sites.data.length === 1 ? "" : "s"}`} />}
        <Stat label="Upcoming publications" to="/calendar" query={upcoming} render={(d: Publication[]) => d.length} hint="Scheduled, not yet published" />
        <Stat label="Workspaces" to="/settings/workspaces" query={workspaces} render={(d: Workspace[]) => d.filter((w) => w.status === "active").length} hint="Active in this organization" />
        {isAdmin ? <Stat label="Members" to="/settings/members" query={members} render={(d: Member[]) => d.length} /> : <div className="stat"><span className="stat-label">Members</span>{restricted}</div>}
        {isAdmin ? (
          <Stat label="Zero-cost AI mode" to="/settings/ai" query={policy} render={(d: AiPolicy) => <Badge tone={d.zero_cost_mode ? "success" : "warning"}>{d.zero_cost_mode ? "On" : "Off"}</Badge>} />
        ) : <div className="stat"><span className="stat-label">Zero-cost AI mode</span>{restricted}</div>}
      </div>
      <Card title="Getting started">
        <p className="muted">Only data reported by the platform is shown here. Modules without a backend yet show no figures.</p>
        <ul className="plain">
          <li><Link to="/products">Register a product</Link> and complete its marketing profile.</li>
          <li>Add knowledge sources to a product, then <Link to="/content">generate content</Link> for review.</li>
          {isAdmin && <li><Link to="/settings/channels">Connect a Mastodon or Bluesky account</Link> to publish.</li>}
          {isAdmin && <li><Link to="/settings/ai">Connect an AI provider</Link> and review the AI policy.</li>}
          {isAdmin && <li><Link to="/settings/members">Invite teammates</Link> to this organization.</li>}
        </ul>
      </Card>
    </>
  );
}
