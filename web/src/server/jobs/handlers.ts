import { z } from "zod";
import { AGENTS } from "@/db/schema";
import { maintenance } from "../agents/maintenance";
import { orchestratorTick, runCycleStage, runSingleAgent, startCycle } from "../agents/orchestrator";
import { collectMetrics } from "../agents/performance";
import { collectAudience } from "../social/audience";
import { socialCadence } from "../social/cadence";
import { refreshStaleVideos } from "../creative/refresh";
import { newsShorts } from "../shorts";
import { socialReplies } from "../social/replies";
import { SpeakPayload, speakForTalk } from "../talk/voice";
import { syndicateBacklog } from "../publishing/syndicate";
import { executeAction, publishDue } from "../agents/publishing";
import { runFollowUps } from "../agents/sales";
import { runIntelTask } from "../intel/run";
import { growthAutopilot } from "../agents/autopilot";
import { sendDueOutreach } from "../acquisition/send";
import { runBusinessDiscovery } from "../acquisition/discover";
import { IMPORT_BATCH, ImportedCandidateSchema } from "../acquisition/import";
import { INTEL_TASKS } from "../intel/tasks";
import { TEACH_STOPPED, markTeachCancelled, processTeachSource } from "../teach/ingest";
import { PermanentError, type JobHandler, type WorkerOptions } from "./worker";

function parse<T>(schema: z.ZodType<T>, payload: unknown, kind: string): T {
  const r = schema.safeParse(payload);
  if (!r.success) throw new PermanentError(`Invalid payload for ${kind}: ${r.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  return r.data;
}

const StartPayload = z.object({ organizationId: z.number().int().positive(), productId: z.number().int().positive(), manual: z.boolean().optional() });
const StagePayload = z.object({ cycleId: z.number().int().positive() });
const ActionPayload = z.object({ actionId: z.number().int().positive() });
const IntelPayload = z.object({
  organizationId: z.number().int().positive(),
  productId: z.number().int().positive(),
  task: z.enum(INTEL_TASKS),
  opportunityId: z.number().int().positive().optional(),
});
const ImportPayload = z.object({
  organizationId: z.number().int().positive(),
  productId: z.number().int().positive(),
  candidates: z.array(ImportedCandidateSchema).min(1).max(IMPORT_BATCH),
});
const TeachPayload = z.object({ sourceId: z.number().int().positive() });
const NewsPayload = z.object({ organizationId: z.number().int().positive().optional(), force: z.boolean().optional() });
const RepliesPayload = z.object({ organizationId: z.number().int().positive().optional() });
const AgentPayload = z.object({ organizationId: z.number().int().positive(), productId: z.number().int().positive(), agent: z.enum(AGENTS) });

export const handlers: Record<string, JobHandler> = {
  "publish.due": ({ db }) => publishDue(db),
  "orchestrator.tick": ({ db }) => orchestratorTick(db),
  "sales.followups": ({ db }) => runFollowUps(db),
  // Also catches up articles published before a blog network was connected (one copy a day).
  // Old-style ad videos in posts still to publish are re-made first, then the day's posts are planned.
  "social.cadence": async ({ db }) => ({ refreshedVideos: await refreshStaleVideos(db), ...(await socialCadence(db)), syndicated: await syndicateBacklog(db) }),
  // Narrated trending-news Shorts for YouTube (only for organisations that switched them on).
  // A payload { organizationId, force } (the "Make one now" button) makes one video for that organisation at once.
  // Talk reads the CMO's answers aloud with the Kokoro voice (the web server waits for this job).
  "talk.speak": ({ job }) => speakForTalk(parse(SpeakPayload, job.payload, job.kind)),
  "news.shorts": ({ db, job, signal }) => {
    const p = parse(NewsPayload, job.payload, job.kind);
    return newsShorts(db, new Date(), { signal, organizationId: p.organizationId, force: p.force });
  },
  "social.replies": ({ db, job, signal }) => socialReplies(db, new Date(), { signal, organizationId: parse(RepliesPayload, job.payload, job.kind).organizationId }),
  "performance.collect": async ({ db }) => ({ ...(await collectMetrics(db)), audience: await collectAudience(db) }),
  maintenance: ({ db }) => maintenance(db),
  "growth.autopilot": ({ db }) => growthAutopilot(db),
  // Compliant B2B outreach: sends only approved/allowed messages for orgs whose readiness gate passes (no-op otherwise).
  "outreach.send": ({ db }) => sendDueOutreach(db),
  "cycle.start": ({ db, job }) => startCycle(db, parse(StartPayload, job.payload, job.kind)),
  "cycle.stage": ({ db, job, signal }) => {
    const p = parse(StagePayload, job.payload, job.kind);
    return runCycleStage(db, { cycleId: p.cycleId, jobId: job.id, signal, attempts: job.attempts, maxAttempts: job.maxAttempts });
  },
  "action.execute": ({ db, job, signal }) => executeAction(db, parse(ActionPayload, job.payload, job.kind).actionId, signal),
  "intel.run": ({ db, job, signal }) => {
    const p = parse(IntelPayload, job.payload, job.kind);
    return runIntelTask(db, p.task, { organizationId: p.organizationId, productId: p.productId, opportunityId: p.opportunityId, jobId: job.id, signal });
  },
  // Organisations from outside research, checked and qualified like discovered ones.
  "acquisition.import": async ({ db, job, signal }) => {
    const p = parse(ImportPayload, job.payload, job.kind);
    return runBusinessDiscovery(db, { organizationId: p.organizationId, productId: p.productId, jobId: job.id, signal, imported: p.candidates });
  },
  // Teach Aura: reads one source (file, link, transcript) and proposes playbook points for approval.
  "teach.extract": ({ db, job, signal }) => processTeachSource(db, parse(TeachPayload, job.payload, job.kind).sourceId, signal),
  "agent.run": async ({ db, job, signal }) => {
    const p = parse(AgentPayload, job.payload, job.kind);
    await runSingleAgent(db, { ...p, jobId: job.id, signal });
    return { agent: p.agent, ok: true };
  },
};

/** Called when a job is cancelled before it ran, so the record it was working on says why. */
export const JOB_CANCEL_HOOKS: NonNullable<WorkerOptions["onCancelled"]> = {
  "teach.extract": (db, job) => markTeachCancelled(db, parse(TeachPayload, job.payload, job.kind).sourceId, TEACH_STOPPED),
};

/** Maximum simultaneous jobs per kind. */
export const JOB_KIND_LIMITS: Record<string, number> = { "cycle.stage": 2, "action.execute": 3, "intel.run": 2, "acquisition.import": 1, "teach.extract": 1, "news.shorts": 1, "social.replies": 1, "talk.speak": 1 };
