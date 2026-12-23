import { Download } from "lucide-react";
import { useEffect, useState } from "react";
import { errorMessage } from "../../api/client";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, EmptyState, ErrorState, formatDate, Notice, SegmentedControl, SelectField, Skeleton, TextField } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import { actionLabel, canSeeAudit, downloadAuditCsv, isOwner, useAuditEvents, useAuditRetention, useSetRetention, type AuditFilters } from "./api";

function useDebounced<T>(value: T, ms = 300): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return debounced;
}

/** Settings > Activity: who did what in this workspace (admins and owners only). */
export function ActivitySettings() {
  const scope = useScope();
  const toast = useToast();
  const [search, setSearch] = useState("");
  const [area, setArea] = useState<"workspace" | "tenant">("workspace");
  const [exporting, setExporting] = useState(false);
  const q = useDebounced(search.trim());
  const filters: AuditFilters = { q: q || undefined, scope: area };
  const events = useAuditEvents(scope, filters);
  if (!canSeeAudit(scope.role)) return <Notice tone="info">The activity log is available to admins and owners.</Notice>;
  const rows = events.data?.pages.flatMap((p) => p.items) ?? [];

  const exportCsv = async () => {
    setExporting(true);
    try {
      await downloadAuditCsv(scope, filters);
      toast.success("Activity exported.");
    } catch {
      toast.error("The export failed. Please try again.");
    } finally {
      setExporting(false);
    }
  };

  return (
    <>
      <Card
        title="Activity"
        actions={<Button busy={exporting} onClick={() => void exportCsv()}><Download size={16} aria-hidden="true" /> Export CSV</Button>}
      >
        <p className="muted">A record of changes and approvals made by people, access tokens and automation. Exports are limited to 10,000 rows and are themselves recorded here.</p>
        <div className="filters">
          <TextField label="Search" type="search" value={search} onChange={(e) => setSearch(e.target.value)} hint="Filter by what happened, for example approved or provider." />
          <div>
            <span className="field-label" id="audit-scope-label">Show</span>
            <SegmentedControl label="Audit scope" value={area} onChange={setArea} options={[{ value: "workspace", label: "This workspace" }, { value: "tenant", label: "Whole organization" }]} />
          </div>
        </div>
        {events.isPending ? <Skeleton lines={5} label="Loading activity" /> : events.isError ? (
          <ErrorState error={events.error} onRetry={() => void events.refetch()} title="Could not load activity" />
        ) : rows.length === 0 ? (
          <EmptyState title="No activity found">{q ? "Nothing matches your search." : "Actions taken in this workspace will appear here."}</EmptyState>
        ) : (
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Activity log, newest first</caption>
              <thead><tr><th>When</th><th>Who</th><th>What</th><th>About</th></tr></thead>
              <tbody>
                {rows.map((e) => (
                  <tr key={e.id}>
                    <td><time dateTime={e.created_at}>{formatDate(e.created_at)}</time></td>
                    <td>
                      <strong>{e.actor_name ?? "Unknown member"}</strong>
                      {e.actor_email && <div className="small muted">{e.actor_email}</div>}
                      {e.via_token_id && <div className="small"><Badge tone="info">via token</Badge> <span className="muted">{e.via_token_name ?? "removed token"}</span></div>}
                    </td>
                    <td title={e.action}>{actionLabel(e.action)}</td>
                    <td><span className="muted">{e.resource_type.replace(/_/g, " ")}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {events.hasNextPage && <div className="row-actions"><Button busy={events.isFetchingNextPage} onClick={() => void events.fetchNextPage()}>Load more</Button></div>}
      </Card>
      <RetentionCard />
    </>
  );
}

const RETENTION_CHOICES = [{ value: "forever", label: "Keep forever" }, { value: "365", label: "1 year" }, { value: "730", label: "2 years" }, { value: "1095", label: "3 years" }, { value: "2555", label: "7 years" }];

function RetentionCard() {
  const scope = useScope();
  const toast = useToast();
  const retention = useAuditRetention(scope);
  const save = useSetRetention(scope);
  const [value, setValue] = useState<string | null>(null);
  const owner = isOwner(scope.role);
  if (retention.isPending) return <Card title="Retention"><Skeleton lines={2} label="Loading retention" /></Card>;
  if (retention.isError) return <Card title="Retention"><ErrorState error={retention.error} onRetry={() => void retention.refetch()} title="Could not load retention" /></Card>;
  const current = retention.data.retention_days === null ? "forever" : String(retention.data.retention_days);
  const choices = RETENTION_CHOICES.some((c) => c.value === current) ? RETENTION_CHOICES : [...RETENTION_CHOICES, { value: current, label: `${current} days` }];
  const selected = value ?? current;
  const dirty = selected !== current;
  return (
    <Card title="Retention">
      <p className="muted">
        {retention.data.retention_days === null ? "Activity is kept forever." : `Activity older than ${retention.data.retention_days} days is removed automatically.`}
        {retention.data.last_purged_at ? ` Last cleanup: ${formatDate(retention.data.last_purged_at)} (${retention.data.last_purged_count ?? 0} entries).` : ""}
      </p>
      {owner ? (
        <form
          className="form"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate(
              { retention_days: selected === "forever" ? null : Number(selected), expected_version: retention.data.version },
              { onSuccess: () => { setValue(null); toast.success("Retention updated."); } },
            );
          }}
        >
          <SelectField label="Keep activity for" value={selected} onChange={(e) => setValue(e.target.value)} hint="Records of retention changes and cleanups are always kept.">
            {choices.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
          </SelectField>
          {save.isError && <Notice tone="danger">{errorMessage(save.error)}</Notice>}
          <div className="row-actions"><Button type="submit" variant="primary" busy={save.isPending} disabled={!dirty}>Save retention</Button></div>
        </form>
      ) : <p className="small muted">Only the organization owner can change retention.</p>}
    </Card>
  );
}
