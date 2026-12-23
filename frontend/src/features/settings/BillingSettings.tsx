import { ExternalLink } from "lucide-react";
import { useState } from "react";
import { ApiError, errorMessage } from "../../api/client";
import { UsageBar } from "../../components/charts";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { useToast } from "../../components/Toast";
import { Badge, Button, Card, EmptyState, ErrorState, formatDate, Notice, Skeleton } from "../../components/ui";
import { useScope } from "../../tenancy/TenancyProvider";
import { safeHttpUrl } from "../knowledge/api";
import { formatMoney, safeRedirect, useBilling, useCheckout, usePlans, usePortal, useSupportGrants, useDecideGrant, type SupportGrant } from "./billingApi";

const STATUS_TONE: Record<string, "success" | "warning" | "danger" | "info" | "neutral"> = { active: "success", trial: "info", grace: "warning", suspended: "danger", expired: "danger", canceled: "neutral" };

export function BillingSettings() {
  const scope = useScope();
  const isOwner = scope.role === "owner";
  const q = useBilling(scope.tenantId, isOwner);
  const plans = usePlans(isOwner && q.isSuccess);
  const checkout = useCheckout(scope.tenantId);
  const portal = usePortal(scope.tenantId);
  const toast = useToast();
  const [choosing, setChoosing] = useState<string | null>(null);

  if (!isOwner) return <Notice tone="info">Only organization owners can view and change billing.</Notice>;
  if (q.isPending) return <Skeleton lines={6} label="Loading billing" />;
  if (q.isError) {
    if (q.error instanceof ApiError && q.error.status === 404 && q.error.code === "billing_disabled") {
      return <Card><EmptyState title="Billing is not enabled on this deployment">Self-hosted and private deployments do not need a payment provider. Plan limits still apply and are set by your operator.</EmptyState></Card>;
    }
    return <ErrorState error={q.error} onRetry={() => void q.refetch()} title="Could not load billing" />;
  }
  const b = q.data;
  const go = (url: string) => {
    const safe = safeRedirect(url);
    if (!safe) return toast.error("The billing provider returned an unexpected address, so you were not redirected.");
    window.location.assign(safe);
  };

  return (
    <>
      <Card title="Current plan" actions={<Button busy={portal.isPending} disabled={!b.has_billing_customer} onClick={() => portal.mutate(undefined, { onSuccess: (r) => go(r.url), onError: (e) => toast.error(errorMessage(e)) })}>Manage billing</Button>}>
        <dl className="kv">
          <dt>Plan</dt><dd>{b.plan_name ?? "None"}{b.plan_code && <span className="muted"> ({b.plan_code})</span>}</dd>
          <dt>Status</dt><dd>{b.status ? <Badge tone={STATUS_TONE[b.status] ?? "neutral"}>{b.status}</Badge> : "-"}</dd>
          <dt>Current period</dt><dd>{b.current_period_start ? `${formatDate(b.current_period_start)} to ${formatDate(b.current_period_end)}` : "-"}</dd>
          <dt>Provider</dt><dd>{b.provider}</dd>
        </dl>
        {b.status === "grace" && <Notice tone="warning">A payment failed. Your plan stays active until {formatDate(b.grace_until)}; after that, changes are refused until the invoice is paid. Use Manage billing to update your payment method.</Notice>}
        {b.status === "suspended" && <Notice tone="danger">This subscription is suspended. Existing data is kept and readable, but changes are refused until payment is resolved.</Notice>}
        {b.cancel_at_period_end && <Notice tone="info">The subscription ends at the close of the current period, then moves to the default plan.</Notice>}
        {!b.has_billing_customer && <p className="small muted">Manage billing becomes available after your first checkout.</p>}
        {portal.isError && <Notice tone="danger">{errorMessage(portal.error)}</Notice>}
      </Card>
      <Card title="Usage this period">
        {b.entitlements.length === 0 ? <p className="muted">No usage data for this plan.</p> : b.entitlements.filter((e) => e.enabled).map((e) => <UsageBar key={e.key} label={e.key.replace(/[._]/g, " ")} used={e.used} limit={e.limit} unlimited={e.unlimited} unit={e.unit} />)}
        {b.entitlements.some((e) => !e.enabled) && <p className="small muted">Not included in your plan: {b.entitlements.filter((e) => !e.enabled).map((e) => e.key.replace(/[._]/g, " ")).join(", ")}.</p>}
      </Card>
      <Card title="Change plan">
        {plans.isPending ? <Skeleton lines={3} label="Loading plans" /> : plans.isError ? <ErrorState error={plans.error} onRetry={() => void plans.refetch()} title="Could not load plans" /> : (
          <div className="admin-grid">
            {plans.data.map((p) => {
              const current = p.code === b.plan_code;
              const price = p.prices.find((x) => x.interval === "month") ?? p.prices[0];
              return (
                <section key={p.code} className="finding" aria-label={p.name}>
                  <div className="row"><h3>{p.name}</h3>{current && <Badge tone="success">Current</Badge>}</div>
                  <p className="muted">{price?.unit_amount != null ? `${formatMoney(price.unit_amount, price.currency)} per ${price.interval}` : "No self-service price"}</p>
                  <ul className="plain left small">{p.entitlements.filter((e) => e.enabled).slice(0, 6).map((e) => <li key={e.key}>{e.description}: {e.unlimited ? "unlimited" : (e.limit ?? 0).toLocaleString()} {e.unit}</li>)}</ul>
                  <Button variant="primary" disabled={current || price?.unit_amount == null} onClick={() => setChoosing(p.code)}>{current ? "Current plan" : `Switch to ${p.name}`}</Button>
                </section>
              );
            })}
          </div>
        )}
      </Card>
      <Card title="Invoices">
        {b.invoices.length === 0 ? <p className="muted">No invoices yet.</p> : (
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Invoices</caption>
              <thead><tr><th>Date</th><th>Period</th><th>Status</th><th className="num">Due</th><th className="num">Paid</th><th>Invoice</th></tr></thead>
              <tbody>
                {b.invoices.map((i) => {
                  const href = safeHttpUrl(i.hosted_invoice_url);
                  return (
                    <tr key={i.id}>
                      <td>{formatDate(i.created_at)}</td>
                      <td>{i.period_start ? `${formatDate(i.period_start)} to ${formatDate(i.period_end)}` : "-"}</td>
                      <td><Badge tone={i.status === "paid" ? "success" : i.status === "open" ? "warning" : "neutral"}>{i.status}</Badge></td>
                      <td className="num">{formatMoney(i.amount_due, i.currency)}</td>
                      <td className="num">{formatMoney(i.amount_paid, i.currency)}</td>
                      <td>{href ? <a href={href} target="_blank" rel="noopener noreferrer">View <ExternalLink size={12} aria-hidden="true" /><span className="sr-only"> (opens in a new tab)</span></a> : "-"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <ConfirmDialog open={!!choosing} title="Change plan" confirmLabel="Continue to checkout" busy={checkout.isPending} error={checkout.error} onClose={() => { setChoosing(null); checkout.reset(); }}
        onConfirm={() => choosing && checkout.mutate(choosing, { onSuccess: (r) => go(r.url) })}>
        <p>You will be redirected to the payment provider to complete the change. Your plan only changes after the provider confirms payment, not when you return to this page. AURA never sees your card details.</p>
      </ConfirmDialog>
    </>
  );
}

/* ------------------------------------------------------------------ support access */
const GRANT_TONE: Record<string, "success" | "warning" | "danger" | "info" | "neutral"> = { pending: "warning", approved: "success", declined: "neutral", revoked: "neutral", expired: "neutral" };

export function SupportAccessSettings() {
  const scope = useScope();
  const toast = useToast();
  const isOwner = scope.role === "owner";
  const q = useSupportGrants(scope.tenantId);
  const decide = useDecideGrant(scope.tenantId);
  const [pending, setPending] = useState<{ grant: SupportGrant; decision: "approve" | "decline" | "revoke" } | null>(null);
  const [fail, setFail] = useState<unknown>(null);

  if (q.isPending) return <Skeleton lines={3} label="Loading support access" />;
  if (q.isError) {
    if (q.error instanceof ApiError && q.error.status === 403) return <Notice tone="info">Only organization owners can manage support access.</Notice>;
    if (q.error instanceof ApiError && q.error.status === 404) return <Card><EmptyState title="Support access is not available on this deployment">Platform administration is not enabled, so no one can request access to your organization.</EmptyState></Card>;
    return <ErrorState error={q.error} onRetry={() => void q.refetch()} title="Could not load support access" />;
  }
  const COPY = {
    approve: { title: "Approve support access", button: "Approve", text: "The support engineer will be able to view your organization's operational data for the requested time. Every action is audited." },
    decline: { title: "Decline request", button: "Decline", text: "The support engineer will not get access." },
    revoke: { title: "Revoke access", button: "Revoke", text: "Access ends immediately." },
  } as const;
  return (
    <>
      <Notice tone="info">Platform staff cannot see your content. If they need to help with a problem, they must request time-limited access here, and you decide.</Notice>
      <Card title="Support access requests">
        {q.data.length === 0 ? <EmptyState title="No requests">When platform support asks for access to help you, the request appears here for approval.</EmptyState> : (
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Support access grants</caption>
              <thead><tr><th>Requested</th><th>Reason</th><th>Duration</th><th>Status</th><th>Expires</th><th><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>
                {q.data.map((g) => (
                  <tr key={g.id}>
                    <td>{formatDate(g.created_at)}</td>
                    <td style={{ whiteSpace: "pre-wrap" }}>{g.reason}</td>
                    <td>{g.duration_minutes} min</td>
                    <td><Badge tone={GRANT_TONE[g.status] ?? "neutral"}>{g.effective ? "active" : g.status}</Badge></td>
                    <td>{g.expires_at ? formatDate(g.expires_at) : "-"}</td>
                    <td>
                      {isOwner && (
                        <div className="row-actions">
                          {g.status === "pending" && <><Button variant="primary" onClick={() => setPending({ grant: g, decision: "approve" })}>Approve</Button><Button onClick={() => setPending({ grant: g, decision: "decline" })}>Decline</Button></>}
                          {(g.effective || g.status === "approved") && <Button variant="danger" onClick={() => setPending({ grant: g, decision: "revoke" })}>Revoke</Button>}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {pending && (
        <ConfirmDialog open title={COPY[pending.decision].title} confirmLabel={COPY[pending.decision].button} danger={pending.decision === "revoke"} busy={decide.isPending} error={fail} onClose={() => { setPending(null); setFail(null); }}
          onConfirm={() => decide.mutate({ id: pending.grant.id, decision: pending.decision }, { onSuccess: () => { toast.success("Done."); setPending(null); setFail(null); }, onError: setFail })}>
          <p>{COPY[pending.decision].text}</p>
          <p className="small muted">Reason given: {pending.grant.reason}</p>
        </ConfirmDialog>
      )}
    </>
  );
}
