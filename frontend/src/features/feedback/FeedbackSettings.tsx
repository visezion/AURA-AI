import { useState } from "react";
import { errorMessage } from "../../api/client";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, EmptyState, ErrorState, formatDate, Notice, SelectField, Skeleton } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import { FeedbackDialog } from "./FeedbackDialog";
import { FEEDBACK_TYPES, useFeedbackList, useFeedbackStatus, type FeedbackStatus } from "./feedbackApi";

const TONE: Record<FeedbackStatus, "info" | "warning" | "success"> = { new: "info", triaged: "warning", resolved: "success" };

/** Settings tab: members see their own reports; owners and admins see every report and move it along. */
export function FeedbackSettings() {
  const { tenantId, role } = useScope();
  const toast = useToast();
  const canTriage = role === "owner" || role === "admin";
  const [status, setStatus] = useState("");
  const [open, setOpen] = useState(false);
  const list = useFeedbackList(tenantId, status);
  const change = useFeedbackStatus(tenantId);
  const label = (type: string) => FEEDBACK_TYPES.find((t) => t.value === type)?.label ?? type;

  return (
    <Card title="Feedback and issue reports" actions={<Button variant="primary" onClick={() => setOpen(true)}>Send feedback</Button>}>
      <p className="muted">{canTriage ? "Everything your organization has sent, newest first. Mark reports as triaged once you have looked at them and resolved when they are dealt with." : "The feedback you have sent. Owners and admins of your organization can see and triage it."}</p>
      <SelectField label="Status" value={status} onChange={(e) => setStatus(e.target.value)}>
        <option value="">All</option><option value="new">New</option><option value="triaged">Triaged</option><option value="resolved">Resolved</option>
      </SelectField>
      {change.isError && <Notice tone="danger">{errorMessage(change.error)}</Notice>}
      {list.isPending ? <Skeleton lines={3} label="Loading feedback" /> : list.isError ? <ErrorState error={list.error} onRetry={() => void list.refetch()} title="Could not load feedback" /> : list.data.length === 0 ? <EmptyState title="No feedback yet">Use Send feedback to report a problem or suggest an improvement.</EmptyState> : (
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Feedback and issue reports</caption>
            <thead><tr><th>Report</th><th>Type</th><th>Status</th><th>Sent</th>{canTriage && <th><span className="sr-only">Actions</span></th>}</tr></thead>
            <tbody>
              {list.data.map((f) => (
                <tr key={f.id}>
                  <td><div style={{ whiteSpace: "pre-wrap" }}>{f.message}</div>{f.page_url && <div className="small muted">{f.page_url}</div>}</td>
                  <td>{label(f.type)}{f.severity && <div className="small muted">Severity: {f.severity}</div>}</td>
                  <td><Badge tone={TONE[f.status]}>{f.status}</Badge></td>
                  <td>{formatDate(f.created_at)}</td>
                  {canTriage && (
                    <td>
                      {f.status === "new" && <Button disabled={change.isPending} onClick={() => change.mutate({ id: f.id, status: "triaged" }, { onSuccess: () => toast.success("Marked as triaged.") })} aria-label="Mark as triaged">Triage</Button>}{" "}
                      {f.status !== "resolved" && <Button disabled={change.isPending} onClick={() => change.mutate({ id: f.id, status: "resolved" }, { onSuccess: () => toast.success("Marked as resolved.") })} aria-label="Mark as resolved">Resolve</Button>}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <FeedbackDialog open={open} tenantId={tenantId} onClose={() => setOpen(false)} />
    </Card>
  );
}
