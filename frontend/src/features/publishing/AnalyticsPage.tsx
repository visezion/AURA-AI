import { ExternalLink } from "lucide-react";
import { useMemo } from "react";
import { Link } from "react-router-dom";
import { Card, EmptyState, ErrorState, formatDate, Notice, Skeleton } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import { useContentList } from "../content/api";
import { safeHttpUrl } from "../knowledge/api";
import { useChannels, usePublications } from "./api";

/** Engagement on published social posts (the original Analytics page, now a tab of the Analytics hub). */
export function PostsPanel() {
  const scope = useScope();
  // The API returns the oldest 200 first, so ask only for the last 60 days.
  const since = useMemo(() => new Date(Date.now() - 60 * 86_400_000).toISOString(), []);
  const pubs = usePublications(scope, { status: "published", from: since });
  const channels = useChannels(scope);
  const content = useContentList(scope, { product_id: "", status: "", channel: "" });
  const titles = useMemo(() => new Map((content.data?.pages.flatMap((p) => p.items) ?? []).map((c) => [c.id, c.title || c.excerpt?.slice(0, 50) || "Untitled draft"])), [content.data]);
  const channelNames = useMemo(() => new Map((channels.data ?? []).map((c) => [c.id, c.display_name || c.account_handle || c.provider])), [channels.data]);
  const rows = useMemo(() => [...(pubs.data ?? [])].sort((a, b) => (b.published_at ?? "").localeCompare(a.published_at ?? "")), [pubs.data]);

  return (
    <>
      <Notice tone="info">Numbers here are read directly from the platforms (Mastodon, Bluesky) when AURA collects them. Nothing is estimated or projected, and a blank cell means the platform has not reported a value yet.</Notice>
      <Card title="Published posts (last 60 days)">
        {pubs.isPending ? <Skeleton lines={4} label="Loading analytics" /> : pubs.isError ? <ErrorState error={pubs.error} onRetry={() => void pubs.refetch()} title="Could not load analytics" /> : rows.length === 0 ? (
          <EmptyState title="No published posts yet">Once approved content is published from the <Link to="/calendar">Publishing Calendar</Link>, its engagement appears here.</EmptyState>
        ) : (
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Latest collected engagement per published post</caption>
              <thead><tr><th>Post</th><th>Channel</th><th>Published</th><th className="num">Likes</th><th className="num">Reposts</th><th className="num">Replies</th><th>Collected</th></tr></thead>
              <tbody>
                {rows.map((p) => (
                  <tr key={p.id}>
                    <td><Link to={`/content/${p.content_id}`}>{titles.get(p.content_id) ?? "Content item"}</Link>{safeHttpUrl(p.external_url) && <> <a href={safeHttpUrl(p.external_url)!} target="_blank" rel="noopener noreferrer" aria-label="View post on the platform"><ExternalLink size={13} /></a></>}</td>
                    <td>{channelNames.get(p.channel_id) ?? "-"}</td>
                    <td>{formatDate(p.published_at)}</td>
                    <td className="num">{p.metrics ? p.metrics.likes : "-"}</td>
                    <td className="num">{p.metrics ? p.metrics.reposts : "-"}</td>
                    <td className="num">{p.metrics ? p.metrics.replies : "-"}</td>
                    <td>{p.metrics ? formatDate(p.metrics.collected_at) : <span className="muted">Not collected yet</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
