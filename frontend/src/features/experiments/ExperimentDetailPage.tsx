import { ArrowLeft } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import type { Experiment, ExperimentDecision } from "../../api/types";
import { errorMessage } from "../../api/client";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Dialog } from "../../components/Dialog";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, ErrorState, formatDate, Notice, PageHeader, SelectField, Skeleton, TextArea } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import { useDeleteExperiment, useExperiment, useExperimentAction, useExperimentResults } from "./api";
import { ExperimentResultsPanel } from "./ExperimentResultsPanel";
import { canWriteExperiments, STATUS_LABEL, STATUS_TONE, verdictDisplay } from "./logic";

export function ExperimentDetailPage() {
  const { experimentId = "" } = useParams();
  const scope = useScope();
  const query = useExperiment(scope, experimentId);
  if (query.isPending) return <Skeleton lines={6} label="Loading experiment" />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} title="Could not load experiment" />;
  return <Detail experiment={query.data} />;
}

const DECISIONS: Record<ExperimentDecision, string> = {
  adopt_winner: "Adopt the winner (record only; nothing is changed automatically)",
  keep_control: "Keep the control",
  inconclusive: "Inconclusive",
};

function Detail({ experiment }: { experiment: Experiment }) {
  const scope = useScope();
  const toast = useToast();
  const navigate = useNavigate();
  const results = useExperimentResults(scope, experiment.id, experiment.status === "running");
  const action = useExperimentAction(scope, experiment.id);
  const remove = useDeleteExperiment(scope, experiment.id);
  const [confirm, setConfirm] = useState<"start" | "stop" | "delete" | null>(null);
  const [concluding, setConcluding] = useState(false);
  const canWrite = canWriteExperiments(scope.role);
  const result = results.data?.result ?? null;
  const winnerAvailable = verdictDisplay(result).winnerId !== null;

  const run = () => {
    if (confirm === "delete") return remove.mutate(undefined, { onSuccess: () => { toast.success("Draft deleted."); navigate("/experiments"); } });
    if (confirm) action.mutate({ action: confirm }, { onSuccess: () => { toast.success(confirm === "start" ? "Experiment started." : "Experiment stopped."); setConfirm(null); } });
  };

  return (
    <>
      <p><Link to="/experiments" className="back"><ArrowLeft size={14} aria-hidden="true" /> All experiments</Link></p>
      <PageHeader
        title={experiment.name}
        description={experiment.hypothesis}
        actions={canWrite ? (
          <>
            {experiment.status === "draft" && <Button variant="primary" onClick={() => setConfirm("start")}>Start</Button>}
            {experiment.status === "draft" && <Button variant="danger" onClick={() => setConfirm("delete")}>Delete draft</Button>}
            {(experiment.status === "running" || experiment.status === "ready_to_conclude") && <Button onClick={() => setConfirm("stop")}>Stop</Button>}
            {(experiment.status === "ready_to_conclude" || experiment.status === "stopped") && <Button variant="primary" onClick={() => setConcluding(true)}>Record conclusion</Button>}
          </>
        ) : undefined}
      />
      <Card>
        <p>
          <Badge tone={STATUS_TONE[experiment.status]}>{STATUS_LABEL[experiment.status]}</Badge>{" "}
          <span className="muted">Metric: {experiment.metric.replaceAll("_", " ")}{experiment.goal_name ? ` (goal: ${experiment.goal_name})` : ""}. Period {formatDate(experiment.starts_at)} to {formatDate(experiment.ends_at)}. Minimum sample {experiment.min_sample.toLocaleString()} per variant, alpha {experiment.alpha}.</span>
        </p>
        {experiment.status === "ready_to_conclude" && (
          <Notice tone="warning">The stopping condition was met{experiment.ready_reason ? ` (${experiment.ready_reason.replaceAll("_", " ")})` : ""}. Review the frozen result and record a conclusion. AURA never applies a change on its own.</Notice>
        )}
        <ul>
          {experiment.variants.map((v) => (
            <li key={v.id}><strong>{v.name}</strong>{v.is_control && " (control)"}: {v.artifact_label ?? <span className="muted">artifact no longer available</span>}</li>
          ))}
        </ul>
      </Card>
      {results.isPending ? <Skeleton lines={4} label="Loading results" /> : results.isError ? (
        <ErrorState error={results.error} onRetry={() => void results.refetch()} title="Could not load results" />
      ) : (
        <ExperimentResultsPanel experiment={experiment} result={result} frozen={results.data.frozen} />
      )}
      {experiment.status === "concluded" && (
        <Card title="Documented result">
          <p><Badge tone="success">{experiment.conclusion_decision ? DECISIONS[experiment.conclusion_decision].split(" (")[0] : "Concluded"}</Badge>{" "}
            {experiment.conclusion_variant_id && <strong>{experiment.variants.find((v) => v.id === experiment.conclusion_variant_id)?.name}</strong>}</p>
          <p>{experiment.conclusion_note}</p>
          <p className="muted small">Concluded {formatDate(experiment.concluded_at)}. Recorded only; no setting or content was changed.</p>
        </Card>
      )}
      <ConfirmDialog
        open={confirm !== null}
        title={confirm === "start" ? "Start experiment" : confirm === "stop" ? "Stop experiment" : "Delete draft"}
        confirmLabel={confirm === "start" ? "Start" : confirm === "stop" ? "Stop" : "Delete"}
        danger={confirm === "delete"}
        busy={action.isPending || remove.isPending}
        error={action.error ?? remove.error}
        onConfirm={run}
        onClose={() => setConfirm(null)}
      >
        {confirm === "start" && "Starting freezes the definition: variants, metric, sample size and stopping rule can no longer be edited, so the result cannot be tuned afterwards."}
        {confirm === "stop" && "Stopping ends measurement now. If the stopping condition has not been met, no winner can be declared."}
        {confirm === "delete" && "Only drafts can be deleted. This cannot be undone."}
      </ConfirmDialog>
      {concluding && <ConcludeDialog experiment={experiment} winnerAvailable={winnerAvailable} onClose={() => setConcluding(false)} />}
    </>
  );
}

function ConcludeDialog({ experiment, winnerAvailable, onClose }: { experiment: Experiment; winnerAvailable: boolean; onClose: () => void }) {
  const scope = useScope();
  const toast = useToast();
  const action = useExperimentAction(scope, experiment.id);
  const [decision, setDecision] = useState<ExperimentDecision>(winnerAvailable ? "adopt_winner" : "inconclusive");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = () => {
    if (note.trim().length < 10) return setError("Write at least 10 characters documenting the result and what you will do.");
    setError(null);
    action.mutate({ action: "conclude", decision, note: note.trim() }, { onSuccess: () => { toast.success("Conclusion recorded."); onClose(); } });
  };
  return (
    <Dialog open title="Record conclusion" onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={action.isPending} onClick={submit}>Record</Button></>}>
      <div className="form">
        <SelectField label="Decision" value={decision} onChange={(e) => setDecision(e.target.value as ExperimentDecision)}>
          {(Object.keys(DECISIONS) as ExperimentDecision[]).map((d) => <option key={d} value={d} disabled={d === "adopt_winner" && !winnerAvailable}>{DECISIONS[d]}</option>)}
        </SelectField>
        {!winnerAvailable && <Notice tone="info">No statistically significant winner was found, so adopting a winner is not available.</Notice>}
        <TextArea label="Documented result" required rows={4} maxLength={4000} value={note} onChange={(e) => setNote(e.target.value)} />
        {error && <Notice tone="danger">{error}</Notice>}
        {action.isError && <Notice tone="danger">{errorMessage(action.error)}</Notice>}
      </div>
    </Dialog>
  );
}
