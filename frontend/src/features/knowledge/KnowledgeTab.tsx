import { Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import { errorMessage } from "../../api/client";
import type { KnowledgeSource, SourceKind, SourceStatus } from "../../api/types";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Dialog } from "../../components/Dialog";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, EmptyState, ErrorState, formatDate, Notice, SelectField, Skeleton, TextArea, TextField } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import { safeHttpUrl, useAddSource, useDeleteSource, useKnowledgeSearch, useRefreshSource, useSources } from "./api";
import { useSubmitKey } from "../../api/useSubmitKey";

const STATUS_TONE: Record<SourceStatus, "neutral" | "success" | "warning" | "danger" | "info"> = { queued: "info", ingesting: "info", ready: "success", failed: "danger", disabled: "neutral" };
const KIND_LABEL: Record<SourceKind, string> = { url: "Web page", github_repo: "GitHub repository", text: "Pasted text", file: "File" };

export function SourceLink({ uri, children }: { uri: string | null; children?: string }) {
  const href = safeHttpUrl(uri);
  if (!uri) return <span className="muted">-</span>;
  return href ? <a href={href} target="_blank" rel="noopener noreferrer">{children ?? uri}</a> : <span>{children ?? uri}</span>;
}

export function KnowledgeTab({ productId, canWrite }: { productId: string; canWrite: boolean }) {
  const scope = useScope();
  const toast = useToast();
  const sources = useSources(scope, productId);
  const refresh = useRefreshSource(scope, productId);
  const remove = useDeleteSource(scope, productId);
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<KnowledgeSource | null>(null);

  return (
    <>
      <Card
        title="Knowledge sources"
        actions={canWrite ? <Button variant="primary" onClick={() => setAdding(true)}><Plus size={16} /> Add source</Button> : undefined}
      >
        <p className="muted">Sources are fetched and indexed so that drafts can cite real product facts. Content from sources is treated as data, never as instructions.</p>
        {sources.isPending ? <Skeleton lines={3} label="Loading sources" /> : sources.isError ? (
          <ErrorState error={sources.error} onRetry={() => void sources.refetch()} title="Could not load sources" />
        ) : sources.data.length === 0 ? (
          <EmptyState title="No knowledge sources yet" action={canWrite ? <Button variant="primary" onClick={() => setAdding(true)}>Add your first source</Button> : undefined}>
            Add your website, a GitHub repository or pasted text. Once indexed, Content Studio can ground drafts in it.
          </EmptyState>
        ) : (
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Knowledge sources</caption>
              <thead><tr><th>Source</th><th>Type</th><th>Status</th><th>Docs / chunks</th><th>Last indexed</th>{canWrite && <th><span className="sr-only">Actions</span></th>}</tr></thead>
              <tbody>
                {sources.data.map((s) => (
                  <tr key={s.id}>
                    <td><strong>{s.title || s.uri || "Untitled"}</strong>{s.title && s.uri && <div className="small"><SourceLink uri={s.uri} /></div>}</td>
                    <td>{KIND_LABEL[s.kind] ?? s.kind}</td>
                    <td>
                      <Badge tone={STATUS_TONE[s.status] ?? "neutral"}>{s.status}</Badge>
                      {s.status === "failed" && s.error_code && <div className="small muted">{s.error_code}</div>}
                    </td>
                    <td>{s.document_count} / {s.chunk_count}</td>
                    <td>{formatDate(s.last_ingested_at)}</td>
                    {canWrite && (
                      <td>
                        <div className="row-actions">
                          <Button aria-label={`Refresh ${s.title || s.uri || "source"}`} disabled={s.status === "queued" || s.status === "ingesting" || s.status === "disabled" || s.kind === "text"} busy={refresh.isPending && refresh.variables === s.id}
                            onClick={() => refresh.mutate(s.id, { onSuccess: () => toast.success("Refresh queued."), onError: (e) => toast.error(errorMessage(e)) })}><RefreshCw size={16} /></Button>
                          <Button variant="danger" aria-label={`Delete ${s.title || s.uri || "source"}`} onClick={() => setDeleting(s)}><Trash2 size={16} /></Button>
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {sources.hasNextPage && <div className="more"><Button busy={sources.isFetchingNextPage} onClick={() => void sources.fetchNextPage()}>Load more</Button></div>}
        <div aria-live="polite" className="sr-only">{sources.data?.some((s) => s.status === "ingesting" || s.status === "queued") ? "Indexing in progress" : ""}</div>
      </Card>
      <SearchCard productId={productId} />
      {adding && <AddSourceDialog productId={productId} onClose={() => setAdding(false)} />}
      <ConfirmDialog
        open={!!deleting}
        title="Delete knowledge source?"
        confirmLabel="Delete source"
        danger
        busy={remove.isPending}
        error={remove.error}
        onConfirm={() => deleting && remove.mutate(deleting.id, { onSuccess: () => { setDeleting(null); toast.success("Source deleted."); } })}
        onClose={() => { remove.reset(); setDeleting(null); }}
      >
        Its indexed chunks will be removed. Existing drafts keep their text, but evidence from this source will no longer be searchable.
      </ConfirmDialog>
    </>
  );
}

function AddSourceDialog({ productId, onClose }: { productId: string; onClose: () => void }) {
  const scope = useScope();
  const toast = useToast();
  const add = useAddSource(scope, productId);
  const key = useSubmitKey();
  const [kind, setKind] = useState<"url" | "github_repo" | "text">("url");
  const [uri, setUri] = useState("");
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [crawl, setCrawl] = useState(false);
  const [maxPages, setMaxPages] = useState("10");
  const [error, setError] = useState<string | null>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    if (kind === "text") {
      if (!text.trim()) return setError("Paste some text to index.");
    } else {
      const u = safeHttpUrl(uri.trim());
      if (!u) return setError(kind === "github_repo" ? "Enter a full https URL such as https://github.com/owner/repo." : "Enter a full http(s) URL, for example https://example.com.");
    }
    const body = kind === "text"
      ? { kind, text: text.trim(), title: title.trim() || undefined }
      : { kind, uri: uri.trim(), title: title.trim() || undefined, crawl: kind === "url" && crawl ? { max_pages: Math.min(50, Math.max(1, Number(maxPages) || 10)) } : undefined };
    add.mutate({ body, key: key.get() }, { onSuccess: () => { key.reset(); toast.success("Source added. Indexing will start shortly."); onClose(); } });
  };

  return (
    <Dialog open title="Add knowledge source" onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" form="add-source" busy={add.isPending}>Add source</Button></>}>
      <form id="add-source" className="form" onSubmit={submit}>
        <SelectField label="Source type" value={kind} onChange={(e) => { setKind(e.target.value as typeof kind); setError(null); }}>
          <option value="url">Web page or site</option>
          <option value="github_repo">GitHub repository</option>
          <option value="text">Pasted text</option>
        </SelectField>
        {kind !== "text" && <TextField label={kind === "github_repo" ? "Repository URL" : "URL"} type="url" inputMode="url" required value={uri} onChange={(e) => setUri(e.target.value)} placeholder={kind === "github_repo" ? "https://github.com/owner/repo" : "https://example.com"} />}
        <TextField label="Title (optional)" maxLength={160} value={title} onChange={(e) => setTitle(e.target.value)} />
        {kind === "text" && <TextArea label="Text" rows={8} required value={text} onChange={(e) => setText(e.target.value)} hint="Facts, FAQs, positioning. Do not paste secrets or personal data." />}
        {kind === "url" && (
          <>
            <label className="check"><input type="checkbox" checked={crawl} onChange={(e) => setCrawl(e.target.checked)} /> Also follow links on the same site</label>
            {crawl && <TextField label="Maximum pages" type="number" min={1} max={50} value={maxPages} onChange={(e) => setMaxPages(e.target.value)} />}
          </>
        )}
        {(error || add.isError) && <Notice tone="danger">{error ?? errorMessage(add.error)}</Notice>}
      </form>
    </Dialog>
  );
}

function SearchCard({ productId }: { productId: string }) {
  const scope = useScope();
  const search = useKnowledgeSearch(scope, productId);
  const [query, setQuery] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (query.trim()) search.mutate(query.trim());
  };
  return (
    <Card title="Search evidence">
      <p className="muted">Test what the knowledge base can support. Results are the exact snippets drafts can cite.</p>
      <form className="row" onSubmit={submit} role="search">
        <div className="grow"><TextField label="Search query" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="e.g. pricing, supported platforms" /></div>
        <Button type="submit" variant="primary" busy={search.isPending} disabled={!query.trim()}><Search size={16} /> Search</Button>
      </form>
      <div aria-live="polite">
        {search.isError && <Notice tone="danger">{errorMessage(search.error)}</Notice>}
        {search.data && search.data.length === 0 && <EmptyState title="No matching evidence">Nothing in the indexed sources matches. Add a source that covers this topic.</EmptyState>}
        {search.data && search.data.length > 0 && (
          <ul className="plain evidence-list">
            {search.data.map((hit) => (
              <li key={hit.chunk_id} className="evidence">
                <p className="evidence-text">{hit.text}</p>
                <p className="small muted">
                  {hit.title ? `${hit.title} - ` : ""}<SourceLink uri={hit.source_uri} /> - relevance {hit.score.toFixed(2)}
                </p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}
