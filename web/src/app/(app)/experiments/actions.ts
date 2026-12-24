"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getDb } from "@/db";
import { CHANNELS, experiments, organizations, products } from "@/db/schema";
import { DEFAULT_DURATION_DAYS, EXPERIMENT_KINDS, EXPERIMENT_METRICS, POST_METRICS, computeBaseline, createExperimentRecord, isPageKind, planOf, variantsOf, type ExperimentKind, type ExperimentMetric, type VariantDef, type VariantFilter } from "@/server/agents/experiments";
import { audit } from "@/server/audit";
import { requireSession } from "@/server/auth";
import { queueIntelTask } from "@/server/intel/tasks";
import { canRunExperiments } from "@/server/policy";

const back = (productId: number, q: string) => `/experiments?product=${productId}&${q}`;
const fail = (productId: number, msg: string) => redirect(back(productId, `error=${encodeURIComponent(msg)}`));

export async function startExperiment(experimentId: number): Promise<void> {
  const { user, organization } = await requireSession("admin");
  const db = await getDb();
  const [org] = await db.select().from(organizations).where(eq(organizations.id, organization.id));
  const [exp] = await db.select().from(experiments).where(and(eq(experiments.id, experimentId), eq(experiments.organizationId, organization.id)));
  if (!org || !exp) throw new Error("Experiment not found");
  if (exp.status !== "planned") fail(exp.productId, "Only a planned experiment can be started.");
  if (!canRunExperiments(org)) fail(exp.productId, "Experiments need autonomy level 4 or higher, and the organisation must not be paused or stopped.");
  const days = Math.min(60, Math.max(7, planOf(exp).durationDays ?? DEFAULT_DURATION_DAYS));
  const now = new Date();
  // The baseline is measured from real data right before the start, not when the idea was written down.
  const baseline = await computeBaseline(db, {
    organizationId: organization.id,
    productId: exp.productId,
    kind: exp.kind,
    metric: exp.metric,
    pageId: isPageKind(exp.kind) ? variantsOf(exp)[0]?.pageId : undefined,
  });
  const rows = await db
    .update(experiments)
    .set({ status: "running", startAt: now, endAt: new Date(now.getTime() + days * 86_400_000), baseline })
    .where(and(eq(experiments.id, experimentId), eq(experiments.organizationId, organization.id), eq(experiments.status, "planned")))
    .returning({ id: experiments.id });
  if (!rows.length) fail(exp.productId, "Only a planned experiment can be started.");
  await audit(db, organization.id, { type: "user", id: String(user.id) }, "experiment.started", `experiment:${experimentId}`, { days });
  revalidatePath("/experiments");
  redirect(back(exp.productId, "notice=started"));
}

export async function cancelExperiment(experimentId: number): Promise<void> {
  const { user, organization } = await requireSession("admin");
  const db = await getDb();
  const rows = await db
    .update(experiments)
    .set({ status: "cancelled", decision: "Cancelled by a person. No conclusion was drawn." })
    .where(and(eq(experiments.id, experimentId), eq(experiments.organizationId, organization.id)))
    .returning({ productId: experiments.productId, status: experiments.status });
  if (!rows.length) throw new Error("Experiment not found");
  await audit(db, organization.id, { type: "user", id: String(user.id) }, "experiment.cancelled", `experiment:${experimentId}`);
  revalidatePath("/experiments");
}

export async function reviewNow(productId: number): Promise<void> {
  const { organization } = await requireSession("admin");
  const db = await getDb();
  const [product] = await db.select({ id: products.id }).from(products).where(and(eq(products.id, productId), eq(products.organizationId, organization.id)));
  if (!product) throw new Error("Product not found");
  const job = await queueIntelTask(db, { organizationId: organization.id, productId, task: "experiments" });
  redirect(back(productId, job ? "notice=queued" : "notice=already_queued"));
}

function readFilter(fd: FormData, prefix: "a" | "b"): VariantFilter {
  const f: VariantFilter = {};
  const angle = String(fd.get(`${prefix}_angle`) ?? "").trim().slice(0, 40);
  if (angle) f.angle = angle;
  const channel = String(fd.get(`${prefix}_channel`) ?? "");
  if ((CHANNELS as readonly string[]).includes(channel)) f.channel = channel;
  const link = String(fd.get(`${prefix}_hasLink`) ?? "");
  if (link === "yes") f.hasLink = true;
  if (link === "no") f.hasLink = false;
  const from = String(fd.get(`${prefix}_hourFrom`) ?? "").trim();
  const to = String(fd.get(`${prefix}_hourTo`) ?? "").trim();
  if (from !== "" && Number.isInteger(Number(from)) && Number(from) >= 0 && Number(from) <= 23) f.hourFrom = Number(from);
  if (to !== "" && Number.isInteger(Number(to)) && Number(to) >= 1 && Number(to) <= 24) f.hourTo = Number(to);
  return f;
}

export async function createExperiment(productId: number, formData: FormData): Promise<void> {
  const { user, organization } = await requireSession("admin");
  const db = await getDb();
  const [product] = await db.select({ id: products.id }).from(products).where(and(eq(products.id, productId), eq(products.organizationId, organization.id)));
  if (!product) throw new Error("Product not found");
  const kindRaw = String(formData.get("kind") ?? "post");
  const kind = ((EXPERIMENT_KINDS as readonly string[]).includes(kindRaw) ? kindRaw : "post") as ExperimentKind;
  const metricRaw = String(formData.get("metric") ?? "");
  const metric = (POST_METRICS as readonly string[]).includes(metricRaw) ? (metricRaw as ExperimentMetric) : undefined;
  if (!isPageKind(kind) && kind !== "outreach" && !(EXPERIMENT_METRICS as readonly string[]).includes(metricRaw)) fail(productId, "Choose a metric.");
  const variants: VariantDef[] = (["a", "b"] as const).map((p) => ({
    key: String(formData.get(`${p}_key`) ?? "").trim().slice(0, 40) || p.toUpperCase(),
    description: String(formData.get(`${p}_description`) ?? "").trim().slice(0, 200),
    filter: kind === "outreach" ? undefined : readFilter(formData, p),
    subject: kind === "outreach" ? String(formData.get(`${p}_subject`) ?? "").trim().slice(0, 200) : undefined,
  }));
  const num = (k: string) => {
    const v = String(formData.get(k) ?? "").trim();
    return v === "" ? undefined : Number(v);
  };
  const budgetUsd = num("budgetUsd");
  const res = await createExperimentRecord(db, {
    organizationId: organization.id,
    productId,
    kind,
    hypothesis: String(formData.get("hypothesis") ?? ""),
    metric,
    variants: isPageKind(kind) ? undefined : variants,
    minSamplePerVariant: num("minSample"),
    durationDays: num("durationDays"),
    successCriteria: String(formData.get("successCriteria") ?? ""),
    budgetMicros: budgetUsd && Number.isFinite(budgetUsd) ? Math.round(budgetUsd * 1_000_000) : 0,
  });
  if (!res.ok) fail(productId, res.error);
  else {
    await audit(db, organization.id, { type: "user", id: String(user.id) }, "experiment.created", `experiment:${res.id}`, { kind });
  }
  revalidatePath("/experiments");
  redirect(back(productId, "notice=created"));
}
