import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db";
import { actions, cycles, jobs, organizations } from "@/db/schema";
import { audit } from "../audit";
import { recordDecision } from "./decisions";

/**
 * Job kinds that can reach the outside world (publish, send, execute an approved action). An emergency
 * stop cancels every queued and running job of the organization, which includes all of these; the list is
 * used for the report so it is clear what was external.
 */
export function isExternalJob(kind: string, payload: Record<string, unknown>): boolean {
  if (kind === "action.execute" || kind === "publish.due" || kind === "sales.followups") return true;
  if (/^(publish|outreach|email|send)/.test(kind)) return true;
  if (kind === "agent.run") return ["publishing", "sales", "outreach"].includes(String(payload.agent ?? ""));
  if (kind === "intel.run") return ["outreach", "content", "landing"].includes(String(payload.task ?? ""));
  return false;
}

export type EmergencyReport = { cancelledQueued: number; cancelledRunning: number; externalCancelled: number; actionsBlocked: number; cyclesCancelled: number };

/**
 * Turns the emergency stop on.
 * 1. Sets emergency_stop and paused on the organization. Every executor and the worker read these at execution time
 *    (evaluatePublish/evaluateEmail/evaluateConsequential and authorize all return deny), so nothing new starts.
 * 2. Cancels every queued job of the organization (status cancelled).
 * 3. Cancels every running job of the organization the same way. That clears the lock and lease, so the worker's
 *    next heartbeat (at most 20 s later) finds the job gone and aborts its AbortSignal; the job's own result is
 *    then discarded (complete/fail only update rows that are still "running"). A step already in flight inside the
 *    handler (one HTTP request) may still finish; the next step is refused by the policy checks in (1).
 * 4. Approved/executing actions that were waiting for a job become "blocked" so a later resume does not run them.
 * 5. Running marketing cycles are cancelled; one decision and one audit row are written.
 */
export async function engageEmergencyStop(db: Db, organizationId: number, actor: { userId: number | null; label?: string }): Promise<EmergencyReport> {
  const now = new Date();
  await db.update(organizations).set({ emergencyStop: true, paused: true }).where(eq(organizations.id, organizationId));
  const live = await db
    .select({ id: jobs.id, kind: jobs.kind, payload: jobs.payload, status: jobs.status })
    .from(jobs)
    .where(and(eq(jobs.organizationId, organizationId), inArray(jobs.status, ["queued", "running"])));
  const ids = live.map((j) => j.id);
  if (ids.length) {
    await db
      .update(jobs)
      .set({ status: "cancelled", lastError: "Cancelled by emergency stop.", finishedAt: now, updatedAt: now, lockedBy: null, leaseUntil: null })
      .where(and(inArray(jobs.id, ids), inArray(jobs.status, ["queued", "running"])));
  }
  const blocked = await db
    .update(actions)
    .set({ status: "blocked", error: "Cancelled by emergency stop. Approve again after resuming if it is still wanted." })
    .where(and(eq(actions.organizationId, organizationId), inArray(actions.status, ["approved", "executing"])))
    .returning({ id: actions.id });
  const stoppedCycles = await db
    .update(cycles)
    .set({ status: "cancelled", finishedAt: now })
    .where(and(eq(cycles.organizationId, organizationId), eq(cycles.status, "running")))
    .returning({ id: cycles.id });
  const report: EmergencyReport = {
    cancelledQueued: live.filter((j) => j.status === "queued").length,
    cancelledRunning: live.filter((j) => j.status === "running").length,
    externalCancelled: live.filter((j) => isExternalJob(j.kind, j.payload)).length,
    actionsBlocked: blocked.length,
    cyclesCancelled: stoppedCycles.length,
  };
  const actorLabel = actor.userId == null ? (actor.label ?? "system") : `user:${actor.userId}`;
  await recordDecision(db, {
    organizationId,
    actor: actorLabel,
    category: "emergency_stop",
    action: "emergency_stop.on",
    subjectType: "organization",
    subjectId: organizationId,
    rationale: "Emergency stop turned on: all external actions are denied and queued and running jobs were cancelled.",
    inputs: { ...report },
    policyDecision: "n/a",
    outcome: "done",
  });
  await audit(db, organizationId, actor.userId == null ? { type: "system", id: actor.label ?? "system" } : { type: "user", id: String(actor.userId) }, "control.emergency_stop", `org:${organizationId}`, { ...report });
  return report;
}

/** Clears the emergency stop (the caller has already checked owner role and the RESUME confirmation). The organization stays paused and nothing cancelled is re-queued. */
export async function clearEmergencyStop(db: Db, organizationId: number, userId: number): Promise<void> {
  await db.update(organizations).set({ emergencyStop: false }).where(eq(organizations.id, organizationId));
  await recordDecision(db, {
    organizationId,
    actor: `user:${userId}`,
    category: "emergency_stop",
    action: "emergency_stop.off",
    subjectType: "organization",
    subjectId: organizationId,
    rationale: "An owner typed RESUME and cleared the emergency stop. AURA stays paused; cancelled jobs and blocked actions are not re-queued.",
    outcome: "done",
  });
  await audit(db, organizationId, { type: "user", id: String(userId) }, "control.emergency_cleared", `org:${organizationId}`, {
    note: "Agents stay paused until someone resumes them.",
  });
}

