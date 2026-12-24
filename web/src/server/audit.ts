import type { Db } from "@/db";
import { auditLog } from "@/db/schema";

export type AuditActor = { type: "user" | "agent" | "system"; id: string };

/** Append-only audit trail. Never put secrets in `details`. */
export async function audit(
  db: Db,
  organizationId: number | null,
  actor: AuditActor,
  action: string,
  target = "",
  details: Record<string, unknown> = {},
): Promise<void> {
  await db.insert(auditLog).values({
    organizationId,
    actorType: actor.type,
    actorId: actor.id,
    action,
    target,
    details,
  });
}
