import { Clock } from "lucide-react";
import { Card, PageHeader } from "../components/ui";
import type { ModuleDef } from "../modules";

export function NotAvailable({ module }: { module: ModuleDef }) {
  const Icon = module.icon;
  return (
    <>
      <PageHeader title={module.label} />
      <Card>
        <div className="empty">
          <div className="empty-icon" aria-hidden="true"><Icon size={30} /></div>
          <h2 className="h3"><Clock size={16} aria-hidden="true" /> Not available yet</h2>
          <p className="muted">{module.summary} This module has no backend yet, so no data or metrics are shown here.</p>
          {module.plans.length > 0 && (
            <>
              <p><strong>Planned capabilities</strong></p>
              <ul className="plain left">{module.plans.map((p) => <li key={p}>{p}</li>)}</ul>
            </>
          )}
        </div>
      </Card>
    </>
  );
}
