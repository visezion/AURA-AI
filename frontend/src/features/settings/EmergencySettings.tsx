import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { OctagonAlert } from "lucide-react";
import { useState } from "react";
import { api, errorMessage, tenantPath } from "../../api/client";
import type { EmergencyCapability, EmergencyStopEntry } from "../../api/types";
import { Dialog } from "../../components/Dialog";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, ErrorState, Notice, SelectField, Skeleton, TextField } from "../../components/ui";
import { useTenancy } from "../../tenancy/TenancyProvider";

export const CAPABILITIES: { value: EmergencyCapability; label: string; help: string }[] = [
  { value: "all", label: "Everything", help: "Halts publishing, AI generation and background jobs." },
  { value: "publishing", label: "Publishing", help: "Blocks any external publishing action." },
  { value: "ai", label: "AI generation", help: "Blocks all AI provider calls." },
  { value: "jobs", label: "Background jobs", help: "Pauses scheduled and queued jobs." },
];

/** GET returns a list of active stops (tenant-level and platform-wide); anything else is treated as none. */
export function normalizeStops(data: unknown): EmergencyStopEntry[] {
  return Array.isArray(data) ? data.filter((x): x is EmergencyStopEntry => !!x && typeof x === "object" && typeof (x as { capability?: unknown }).capability === "string") : [];
}

export function useEmergencyStops(tenantId: string, enabled = true) {
  return useQuery({
    queryKey: ["emergency-stop", tenantId],
    queryFn: async ({ signal }) => normalizeStops(await api<unknown>("GET", tenantPath(tenantId, "/emergency-stop"), { signal })),
    enabled,
    refetchInterval: 30_000,
  });
}

export function EmergencySettings() {
  const { active, isAdmin } = useTenancy();
  const tenantId = active!.tenant_id;
  const qc = useQueryClient();
  const toast = useToast();
  const query = useEmergencyStops(tenantId, isAdmin);
  const [open, setOpen] = useState(false);
  const clear = useMutation({
    mutationFn: (capability: string | null) => api("DELETE", tenantPath(tenantId, "/emergency-stop"), { query: { capability } }),
    onSuccess: () => { toast.success("Emergency stop cleared."); void qc.invalidateQueries({ queryKey: ["emergency-stop", tenantId] }); },
    onError: (e) => toast.error(errorMessage(e)),
  });

  if (!isAdmin) return <Card title="Emergency stop"><Notice tone="info">Only organization owners and admins can use the emergency stop.</Notice></Card>;
  const stops = query.data ?? [];
  return (
    <Card title="Emergency stop" actions={<Button variant="danger" onClick={() => setOpen(true)}><OctagonAlert size={16} /> Activate stop</Button>}>
      <p className="muted">Immediately halts selected automated capabilities for the whole organization. Use it if something is behaving unexpectedly. Clearing it resumes normal policy-controlled operation.</p>
      {query.isPending ? <Skeleton lines={2} label="Loading emergency stop state" /> : query.isError ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : stops.length === 0 ? (
        <Notice tone="success">No emergency stop is active.</Notice>
      ) : (
        <>
          <Notice tone="danger">An emergency stop is active.</Notice>
          <ul className="provider-list">{stops.map((s) => (
            <li key={s.id ?? `${s.scope}-${s.capability}`} className="provider">
              <div className="provider-main"><strong><Badge tone="danger">{s.capability}</Badge></strong>{s.scope === "platform" && <span className="muted small">Platform-wide stop set by the operator</span>}{s.reason && <span className="muted">Reason: {s.reason}</span>}</div>
              <div className="row-actions">{s.scope === "platform" ? <span className="muted small">Only the platform operator can clear this.</span> : <Button onClick={() => clear.mutate(s.capability)} busy={clear.isPending}>Clear</Button>}</div>
            </li>))}
          </ul>
        </>
      )}
      <ActivateDialog open={open} tenantId={tenantId} onClose={() => setOpen(false)} />
    </Card>
  );
}

export function ActivateDialog({ open, tenantId, onClose }: { open: boolean; tenantId: string; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [capability, setCapability] = useState<EmergencyCapability>("all");
  const [reason, setReason] = useState("");
  const activate = useMutation({
    mutationFn: () => api("POST", tenantPath(tenantId, "/emergency-stop"), { body: { capability, reason: reason.trim() } }),
    onSuccess: () => { toast.success("Emergency stop activated."); setReason(""); void qc.invalidateQueries({ queryKey: ["emergency-stop", tenantId] }); onClose(); },
  });
  const help = CAPABILITIES.find((c) => c.value === capability)?.help;
  return (
    <Dialog open={open} title="Activate emergency stop" onClose={() => { activate.reset(); onClose(); }}>
      <form className="form" onSubmit={(e) => { e.preventDefault(); activate.mutate(); }}>
        <SelectField label="What to stop" value={capability} onChange={(e) => setCapability(e.target.value as EmergencyCapability)} hint={help}>
          {CAPABILITIES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
        </SelectField>
        <TextField label="Reason" required minLength={3} value={reason} onChange={(e) => setReason(e.target.value)} hint="Recorded in the audit log." />
        {activate.isError && <Notice tone="danger">{errorMessage(activate.error)}</Notice>}
        <div className="dialog-foot inline"><Button onClick={onClose}>Cancel</Button><Button type="submit" variant="danger" busy={activate.isPending}>Activate stop</Button></div>
      </form>
    </Dialog>
  );
}
