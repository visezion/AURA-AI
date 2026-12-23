import { Check } from "lucide-react";
import { Link } from "react-router-dom";
import { errorMessage } from "../../api/client";
import type { ContentPage, ContentSummary } from "../../api/types";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, Skeleton } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import { useContentActions } from "../content/api";

type Query = { isPending: boolean; isError: boolean; data?: ContentPage };

const QA_TONE = { pass: "success", warn: "warning", fail: "danger", pending: "info" } as const;

function ApprovalRow({ item, canApprove }: { item: ContentSummary; canApprove: boolean }) {
  const scope = useScope();
  const toast = useToast();
  const { approve } = useContentActions(scope, item.id);
  const ready = item.qa_status === "pass" || item.qa_status === "warn";
  return (
    <li className="approval-row">
      <div>
        <strong>{item.title || `${item.channel} ${item.format}`}</strong>
        {item.excerpt && <p className="small muted">{item.excerpt}</p>}
        <span className="small"><Badge tone={QA_TONE[item.qa_status]}>quality {item.qa_status}</Badge> {item.channel}</span>
      </div>
      <div className="row-actions">
        {canApprove && (
          <Button variant="primary" disabled={!ready} busy={approve.isPending} aria-label={`Approve ${item.title || item.channel}`}
            onClick={() => approve.mutate({ version: item.version }, { onSuccess: () => toast.success("Approved."), onError: (e) => toast.error(errorMessage(e)) })}><Check size={16} /> Approve</Button>
        )}
        <Link className="btn" to={`/content/${item.id}`}>Review</Link>
      </div>
    </li>
  );
}

/** The one place a person has to look: drafts waiting for a human decision. Reject (needs a reason) is on the detail page. */
export function ApprovalsCard({ review }: { review: Query }) {
  const scope = useScope();
  const items = review.data?.items ?? [];
  return (
    <Card title="Needs your approval" className="wide">
      {review.isPending ? <Skeleton lines={2} label="Loading approvals" /> : review.isError ? <p className="muted">Unavailable right now.</p> : items.length === 0 ? (
        <p className="muted">Nothing is waiting for you.</p>
      ) : (
        <ul className="plain approvals">
          {items.slice(0, 5).map((item) => <ApprovalRow key={item.id} item={item} canApprove={scope.role !== "viewer"} />)}
        </ul>
      )}
      {items.length > 5 || review.data?.next_cursor ? <p><Link to="/content?status=in_review">See all waiting drafts</Link></p> : null}
    </Card>
  );
}
