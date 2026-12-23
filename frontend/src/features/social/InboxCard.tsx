import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { Engagement } from "../../api/types";
import { errorMessage } from "../../api/client";
import { Dialog } from "../../components/Dialog";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, EmptyState, formatDate, IconButton, SegmentedControl, SelectField, Skeleton } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import { EMPTY_FILTER, KIND_LABEL, REPLYABLE, safeLink, useInbox, useReplyDraft, useSetEngagementStatus, useSyncInbox, type InboxFilter } from "./api";

type Product = { id: string; name: string };

/** One message. The text is third-party data: rendered as plain text, never as markup. */
export function EngagementRow({ item, products, canWrite, onDone }: { item: Engagement; products: Product[]; canWrite: boolean; onDone?: () => void }) {
  const scope = useScope();
  const navigate = useNavigate();
  const toast = useToast();
  const setStatus = useSetEngagementStatus(scope);
  const draft = useReplyDraft(scope);
  const [productId, setProductId] = useState(products[0]?.id ?? "");
  const profile = safeLink(item.author_url);
  const post = safeLink(item.url);
  const replyable = REPLYABLE.includes(item.kind) && canWrite;

  const startReply = () => {
    if (item.reply_content_id) { onDone?.(); navigate(`/content/${item.reply_content_id}`); return; }
    draft.mutate({ id: item.id, productId: productId || products[0]?.id }, {
      onSuccess: (result) => { toast.success("Draft created. It still needs your approval before anything is posted."); onDone?.(); navigate(`/content/${result.content_id}`); },
    });
  };

  return (
    <li className="inbox-item">
      <p className="small">
        <strong>{profile ? <a href={profile} target="_blank" rel="noopener noreferrer nofollow">{item.author_display_name || item.author_handle}</a> : item.author_display_name || item.author_handle}</strong>{" "}
        <span className="muted">{item.author_handle}</span> - {KIND_LABEL[item.kind]} <Badge tone="neutral">{item.provider}</Badge>
        {item.status !== "new" && <> <Badge tone={item.status === "handled" ? "success" : "neutral"}>{item.status}</Badge></>}
      </p>
      {item.text && <blockquote className="inbox-text" cite={post ?? undefined}>{item.text}</blockquote>}
      <p className="muted small">
        <time dateTime={item.created_at_remote}>{formatDate(item.created_at_remote)}</time>
        {post && <> - <a href={post} target="_blank" rel="noopener noreferrer nofollow">View original</a></>}
      </p>
      {canWrite && (
        <div className="row-actions">
          {replyable && products.length > 1 && !item.reply_content_id && (
            <SelectField label="Product" value={productId} onChange={(e) => setProductId(e.target.value)}>
              {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </SelectField>
          )}
          {replyable && (
            <Button variant="primary" busy={draft.isPending} disabled={!item.reply_content_id && products.length === 0} onClick={startReply}>
              {item.reply_content_id ? "Open draft" : "Draft reply"}
            </Button>
          )}
          {item.status === "new" ? (
            <>
              <Button busy={setStatus.isPending} onClick={() => setStatus.mutate({ item, status: "handled" })}>Mark handled</Button>
              <Button variant="ghost" busy={setStatus.isPending} onClick={() => setStatus.mutate({ item, status: "archived" })}>Archive</Button>
            </>
          ) : (
            <Button variant="ghost" busy={setStatus.isPending} onClick={() => setStatus.mutate({ item, status: "new" })}>Move back to new</Button>
          )}
        </div>
      )}
      {(draft.isError || setStatus.isError) && <p role="alert" className="field-error">{errorMessage(draft.error ?? setStatus.error)}</p>}
    </li>
  );
}

export function InboxDialog({ open, onClose, products, canWrite }: { open: boolean; onClose: () => void; products: Product[]; canWrite: boolean }) {
  const scope = useScope();
  const [filter, setFilter] = useState<InboxFilter>(EMPTY_FILTER);
  const [limit, setLimit] = useState(25);
  const inbox = useInbox(scope, filter, limit);
  const items = inbox.data?.items ?? [];
  return (
    <Dialog open={open} title="Inbox" onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
      <SegmentedControl label="Show" value={filter.status || "all"} onChange={(v) => { setLimit(25); setFilter({ ...filter, status: v === "all" ? "" : v }); }}
        options={[{ value: "new", label: "New" }, { value: "handled", label: "Handled" }, { value: "archived", label: "Archived" }, { value: "all", label: "All" }]} />
      <SelectField label="Type" value={filter.kind} onChange={(e) => { setLimit(25); setFilter({ ...filter, kind: e.target.value as InboxFilter["kind"] }); }}>
        <option value="">Everything</option>
        <option value="mention">Mentions</option>
        <option value="reply">Replies</option>
        <option value="quote">Quotes</option>
        <option value="like">Likes</option>
        <option value="repost">Boosts</option>
        <option value="follow">Follows</option>
      </SelectField>
      {inbox.isPending ? <Skeleton lines={4} label="Loading messages" /> : inbox.isError ? <p role="alert" className="field-error">{errorMessage(inbox.error)}</p> : items.length === 0 ? <p className="muted">Nothing here.</p> : (
        <ul className="plain inbox-list" aria-label="Messages">
          {items.map((item) => <EngagementRow key={item.id} item={item} products={products} canWrite={canWrite} onDone={onClose} />)}
        </ul>
      )}
      {inbox.data?.next_cursor && <Button onClick={() => setLimit((n) => Math.min(n + 25, 100))} disabled={limit >= 100}>Show more</Button>}
    </Dialog>
  );
}

/** Compact inbox for the Command Center: newest messages, with refresh and a full view. */
export function InboxCard({ products, canWrite }: { products: Product[]; canWrite: boolean }) {
  const scope = useScope();
  const toast = useToast();
  const inbox = useInbox(scope, EMPTY_FILTER, 5);
  const sync = useSyncInbox(scope);
  const [all, setAll] = useState(false);
  const items = inbox.data?.items ?? [];
  return (
    <Card title="Inbox" className="wide" actions={
      <span className="row-actions">
        {canWrite && (
          <IconButton label="Check for new messages" disabled={sync.isPending} onClick={() => sync.mutate(undefined, { onSuccess: () => toast.success("Checking your accounts."), onError: (e) => toast.error(errorMessage(e)) })}>
            <RefreshCw size={16} aria-hidden="true" />
          </IconButton>
        )}
        <Button variant="ghost" onClick={() => setAll(true)}>View all</Button>
      </span>
    }>
      {inbox.isPending ? <Skeleton lines={3} label="Loading inbox" /> : inbox.isError ? <p className="muted">Unavailable right now.</p> : items.length === 0 ? (
        <EmptyState title="All caught up">New mentions and replies from your connected accounts show up here. <Link to="/settings/channels">Connect an account</Link></EmptyState>
      ) : (
        <ul className="plain inbox-list" aria-label="New messages">
          {items.map((item) => <EngagementRow key={item.id} item={item} products={products} canWrite={canWrite} />)}
        </ul>
      )}
      <InboxDialog open={all} onClose={() => setAll(false)} products={products} canWrite={canWrite} />
    </Card>
  );
}
