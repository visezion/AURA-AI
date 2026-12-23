import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { api, tenantPath } from "../../../api/client";
import type { AiPolicy } from "../../../api/types";
import { Dialog } from "../../../components/Dialog";
import { useToast } from "../../../components/Toast";
import { Button, Card, ErrorState, Notice, Skeleton, TextField } from "../../../components/ui";
import { aiErrorMessage, type AiPolicyInput } from "./aiApi";

export const CLASSIFICATIONS = ["public", "internal", "confidential", "restricted"];

function money(value: string | number | null | undefined): string {
  const n = Number(value ?? 0);
  return `$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function PolicyTab({ tenantId }: { tenantId: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [paidDialog, setPaidDialog] = useState(false);
  const query = useQuery({ queryKey: ["ai-policy", tenantId], queryFn: ({ signal }) => api<AiPolicy>("GET", tenantPath(tenantId, "/ai-policy"), { signal }) });
  const save = useMutation({
    mutationFn: (input: AiPolicyInput) => api<AiPolicy>("PUT", tenantPath(tenantId, "/ai-policy"), { body: input, idempotencyKey: crypto.randomUUID() }),
    onSuccess: (data) => { qc.setQueryData(["ai-policy", tenantId], data); void qc.invalidateQueries({ queryKey: ["ai-policy", tenantId] }); toast.success("AI policy saved."); },
    onError: (e) => { toast.error(aiErrorMessage(e)); void qc.invalidateQueries({ queryKey: ["ai-policy", tenantId] }); },
  });
  const policy = query.data;
  const input = (p: AiPolicy, patch: Partial<AiPolicyInput>): AiPolicyInput => ({
    zero_cost_mode: p.zero_cost_mode, allowed_classifications: p.allowed_classifications, redact_emails: p.redact_emails ?? false, expected_version: p.version,
    monthly_spend_cap_usd: p.monthly_spend_cap_usd, acknowledge_paid_providers: false, allow_uncapped_spend: false, ...patch,
  });
  const toggleClass = (c: string) => {
    if (!policy) return;
    const next = policy.allowed_classifications.includes(c) ? policy.allowed_classifications.filter((x) => x !== c) : [...policy.allowed_classifications, c];
    save.mutate(input(policy, { allowed_classifications: next }));
  };
  const cap = policy?.monthly_spend_cap_usd != null ? Number(policy.monthly_spend_cap_usd) : null;
  const spent = Number(policy?.month_spend_usd ?? 0);
  const pct = cap ? Math.min(100, (spent / cap) * 100) : 0;

  return (
    <Card title="Cost policy">
      {query.isPending ? <Skeleton label="Loading AI policy" /> : query.isError ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : (
        <div className="form">
          {policy!.zero_cost_mode ? (
            <>
              <Notice tone="success"><strong>Strict zero-additional-cost mode is ON.</strong> AI requests only go to local models or providers with a verified free allowance. Pay-as-you-go cloud providers such as Claude or OpenAI are saved but will not be used, and any request whose billing state is unknown is refused rather than risking a charge.</Notice>
              <div><Button variant="primary" onClick={() => setPaidDialog(true)}>Allow paid providers...</Button></div>
            </>
          ) : (
            <>
              <Notice tone="warning"><strong>Paid providers are allowed.</strong> Requests may be sent to pay-as-you-go providers and can incur charges at the provider. {cap ? "Spending is limited by the monthly cap below." : "There is no spend cap."}</Notice>
              <div>
                <p><strong>This month (estimated):</strong> {money(spent)}{cap ? ` of ${money(cap)} cap` : ""}</p>
                {cap ? <div className={`spend-bar${spent >= cap ? " over" : ""}`} role="progressbar" aria-label="Monthly spend against cap" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${pct}%` }} /></div> : null}
                <p className="hint">Estimates use the token prices you entered for each model plus provider-reported usage. The provider&apos;s own invoice is authoritative. Embeddings are not included. Paid models without prices are refused while a cap is set.</p>
              </div>
              <div className="row-actions" style={{ justifyContent: "flex-start" }}>
                <Button onClick={() => setPaidDialog(true)}>Change spend cap</Button>
                <Button variant="primary" busy={save.isPending} onClick={() => save.mutate(input(policy!, { zero_cost_mode: true }))}>Return to strict zero-cost mode</Button>
              </div>
            </>
          )}
          <fieldset>
            <legend>Data classifications allowed to reach AI providers</legend>
            <p className="hint">Content in unchecked classes is never sent to any provider. Restricted data only ever reaches local providers.</p>
            <div className="checks">
              {CLASSIFICATIONS.map((c) => (
                <label key={c} className="check"><input type="checkbox" checked={policy!.allowed_classifications.includes(c)} disabled={save.isPending} onChange={() => toggleClass(c)} /> {c}</label>
              ))}
            </div>
          </fieldset>
        </div>
      )}
      {paidDialog && policy && <PaidDialog policy={policy} busy={save.isPending} error={save.error} onClose={() => { save.reset(); setPaidDialog(false); }} onSave={(patch) => save.mutate(input(policy, patch), { onSuccess: () => setPaidDialog(false) })} />}
    </Card>
  );
}

function PaidDialog({ policy, busy, error, onClose, onSave }: { policy: AiPolicy; busy: boolean; error: unknown; onClose: () => void; onSave: (patch: Partial<AiPolicyInput>) => void }) {
  const [cap, setCap] = useState(policy.monthly_spend_cap_usd ?? "");
  const [ack, setAck] = useState(!policy.zero_cost_mode);
  const [uncapped, setUncapped] = useState(false);
  const capValue = cap === "" ? null : Number(cap);
  const capInvalid = capValue !== null && (!Number.isFinite(capValue) || capValue <= 0);
  const ok = ack && !capInvalid && (capValue !== null || uncapped);
  return (
    <Dialog open title={policy.zero_cost_mode ? "Allow paid AI providers" : "Monthly spend cap"} onClose={onClose}>
      <form className="form" onSubmit={(e: FormEvent) => { e.preventDefault(); if (ok) onSave({ zero_cost_mode: false, monthly_spend_cap_usd: capValue === null ? null : capValue.toFixed(2), acknowledge_paid_providers: ack, allow_uncapped_spend: capValue === null && uncapped }); }}>
        <p className="muted">Turning off strict zero-cost mode lets AURA send requests to pay-as-you-go providers (for example Claude or OpenAI) and you will be billed by those providers. This change is recorded in the audit log.</p>
        <TextField label="Monthly spend cap (USD)" type="number" min={0.01} step="0.01" value={cap} error={capInvalid ? "Enter an amount greater than zero." : null} onChange={(e) => setCap(e.target.value)} hint="AURA stops routing to paid providers when estimated spend reaches this amount in a calendar month (UTC). Recommended." />
        {capValue === null && <label className="check"><input type="checkbox" checked={uncapped} onChange={(e) => setUncapped(e.target.checked)} /> I accept that there is no spend cap</label>}
        <label className="check"><input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> I understand paid providers may incur charges</label>
        {error ? <Notice tone="danger">{aiErrorMessage(error)}</Notice> : null}
        <div className="dialog-foot inline"><Button onClick={onClose}>Cancel</Button><Button type="submit" variant="primary" busy={busy} disabled={!ok}>{policy.zero_cost_mode ? "Allow paid providers" : "Save cap"}</Button></div>
      </form>
    </Dialog>
  );
}
