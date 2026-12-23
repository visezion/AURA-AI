import { TriangleAlert } from "lucide-react";
import { Link } from "react-router-dom";
import { useScope } from "../../tenancy/TenancyProvider";
import { ATTENTION_LABELS, canSeeHealth, useWorkspaceHealth } from "./api";

/** Shown only when something needs attention; renders nothing while healthy, loading or unavailable. */
export function HealthIndicator() {
  const scope = useScope();
  const allowed = canSeeHealth(scope.role);
  const health = useWorkspaceHealth(scope, allowed, 60_000);
  if (!allowed || !health.data || health.data.status === "ok") return null;
  const reasons = health.data.attention.map((a) => ATTENTION_LABELS[a] ?? a).join("; ");
  return (
    <Link to="/settings/system" className="health-flag" aria-label={`System needs attention: ${reasons}`} title={reasons}>
      <TriangleAlert size={16} aria-hidden="true" /><span className="hide-sm">Needs attention</span>
    </Link>
  );
}
