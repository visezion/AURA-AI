import { asc, eq } from "drizzle-orm";
import type { Metadata } from "next";
import { ConfirmButton, SubmitButton } from "@/components/client";
import { Card, CardTitle, Empty, PageHeader, btnDanger, btnGhost, btnPrimary, btnSecondary, formatDateTime, input, label } from "@/components/ui";
import { getDb } from "@/db";
import { AGENTS, agentSettings, aiModels, aiProviders, type AgentKind } from "@/db/schema";
import { aiSpend } from "@/server/ai/gateway";
import { requireSession } from "@/server/auth";
import { hasRole } from "@/server/auth-core";
import AddProviderForm from "./AddProviderForm";
import ProviderTools from "./ProviderTools";
import { deleteModel, deleteProvider, saveAgentSetting, saveBudget, setModelEnabled, setProviderEnabled } from "./actions";

export const metadata: Metadata = { title: "AI settings" };
export const dynamic = "force-dynamic";

const AGENT_HELP: Record<AgentKind, string> = {
  orchestrator: "Plans cycles and coordinates the other agents.",
  market: "Researches the market and competitors.",
  strategy: "Chooses angles, channels and timing.",
  content: "Writes drafts for posts and emails.",
  sales: "Scores leads and prepares follow-ups.",
  performance: "Reads results and suggests changes.",
  competitor: "Finds and monitors competitors from their public pages.",
  customer: "Finds customer pain points, questions and demand in public discussions.",
  opportunity: "Scores growth opportunities from the evidence collected.",
  seo: "Researches keywords and plans search content.",
  distribution: "Finds directories and listings and prepares submissions.",
  community: "Finds community discussions where the product genuinely helps and drafts replies for a person to post.",
  experiment: "Designs growth experiments and judges results.",
  product_intel: "Turns market evidence into product suggestions.",
  compliance: "Checks drafts for unsupported claims and policy risks.",
  creative: "Writes captions, subtitles and copy for banners, diagrams and videos.",
  outreach: "Qualifies businesses and writes personal, compliant business messages and replies.",
  editor: "Senior editor: scores every AI-written post against a professional checklist and rewrites weak ones before they are scheduled. Give it your strongest model for the best results.",
};

const usd = (micros: number) => `$${(micros / 1_000_000).toFixed(micros % 10_000 === 0 ? 2 : 4)}`;
const price = (micros: number) => (micros / 1_000_000).toString();

export default async function AiSettingsPage() {
  const s = await requireSession("admin");
  const orgId = s.organization.id;
  const isOwner = hasRole(s.role, "owner");
  const db = await getDb();
  const [providers, models, settings, spend] = await Promise.all([
    db.select().from(aiProviders).where(eq(aiProviders.organizationId, orgId)).orderBy(asc(aiProviders.id)),
    db.select().from(aiModels).where(eq(aiModels.organizationId, orgId)).orderBy(asc(aiModels.id)),
    db.select().from(agentSettings).where(eq(agentSettings.organizationId, orgId)),
    aiSpend(db, orgId),
  ]);
  const providerName = new Map(providers.map((p) => [p.id, p.name]));
  const byAgent = new Map(settings.map((a) => [a.agent, a]));
  const org = s.organization;

  return (
    <>
      <PageHeader title="AI settings" subtitle="Connect the AI providers agents may use, set prices and limits, and choose which model each agent uses." />

      <div className="space-y-8">
        <section aria-labelledby="providers-h" className="space-y-4">
          <h2 id="providers-h" className="text-sm font-semibold uppercase tracking-wide text-stone-500 dark:text-stone-400">
            Providers
          </h2>
          {providers.length === 0 && <Empty>No AI provider yet. Without one, agents write with simple templates.</Empty>}
          {providers.map((p) => {
            const pm = models.filter((m) => m.providerId === p.id);
            return (
              <Card key={p.id}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h3 className="text-base font-semibold">
                      {p.name} <span className="text-sm font-normal text-stone-500">({p.kind})</span>
                    </h3>
                    <p className="mt-0.5 text-xs text-stone-500 dark:text-stone-400">
                      {p.baseUrl || "Default address"} · {p.billing === "free" ? "Free" : "Paid"} · {p.timeoutMs / 1000}s timeout · {p.maxRetries} retries ·{" "}
                      {p.encryptedKey ? "Key saved" : "No key"}
                    </p>
                    <p className="mt-1 text-xs">
                      {p.lastCheckAt ? (
                        p.lastCheckOk ? (
                          <span className="text-emerald-700 dark:text-emerald-300">Last test passed {formatDateTime(p.lastCheckAt)}</span>
                        ) : (
                          <span className="text-red-700 dark:text-red-300">Last test failed {formatDateTime(p.lastCheckAt)}: {p.lastError}</span>
                        )
                      ) : (
                        <span className="text-stone-500">Not tested yet</span>
                      )}
                    </p>
                  </div>
                  <div className="flex items-center gap-1">
                    <form action={setProviderEnabled.bind(null, p.id, !p.enabled)}>
                      <SubmitButton className={btnGhost}>{p.enabled ? "Disable" : "Enable"}</SubmitButton>
                    </form>
                    <form action={deleteProvider.bind(null, p.id)}>
                      <ConfirmButton className={btnDanger} message={`Delete ${p.name} and its models?`}>
                        Delete
                      </ConfirmButton>
                    </form>
                  </div>
                </div>
                {!p.enabled && <p className="mt-2 text-xs font-medium text-amber-700 dark:text-amber-300">Disabled: agents will not call this provider.</p>}

                {pm.length > 0 && (
                  <ul className="mt-4 divide-y divide-stone-100 rounded-lg border border-stone-200 text-sm dark:divide-stone-800 dark:border-stone-800">
                    {pm.map((m) => {
                      const unpriced = p.billing === "paid" && m.inputPricePerMTokMicros === 0 && m.outputPricePerMTokMicros === 0;
                      return (
                        <li key={m.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2">
                          <span className="font-medium">{m.label || m.model}</span>
                          <span className="text-xs text-stone-500">{m.model}</span>
                          <span className="text-xs text-stone-500">
                            in ${price(m.inputPricePerMTokMicros)} / out ${price(m.outputPricePerMTokMicros)} per 1M tokens · max {m.maxOutputTokens} tokens
                          </span>
                          {unpriced && <span className="text-xs font-medium text-amber-700 dark:text-amber-300">No prices: never called</span>}
                          {!m.enabled && <span className="text-xs text-stone-500">Disabled</span>}
                          <span className="ml-auto flex gap-1">
                            <form action={setModelEnabled.bind(null, m.id, !m.enabled)}>
                              <SubmitButton className={btnGhost}>{m.enabled ? "Disable" : "Enable"}</SubmitButton>
                            </form>
                            <form action={deleteModel.bind(null, m.id)}>
                              <ConfirmButton className={btnDanger} message={`Remove ${m.model}?`}>
                                Remove
                              </ConfirmButton>
                            </form>
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}
                <div className="mt-4">
                  <ProviderTools providerId={p.id} free={p.billing === "free"} />
                </div>
              </Card>
            );
          })}
          <Card>
            <CardTitle>Add a provider</CardTitle>
            <AddProviderForm />
          </Card>
        </section>

        <section aria-labelledby="agents-h" className="space-y-3">
          <h2 id="agents-h" className="text-sm font-semibold uppercase tracking-wide text-stone-500 dark:text-stone-400">
            Which model each agent uses
          </h2>
          {models.length === 0 ? (
            <Empty>Add a model above, then assign it to agents here.</Empty>
          ) : (
            <div className="space-y-3">
              {AGENTS.map((agent) => {
                const cur = byAgent.get(agent);
                return (
                  <Card key={agent}>
                    <form action={saveAgentSetting} className="grid items-end gap-3 sm:grid-cols-6">
                      <input type="hidden" name="agent" value={agent} />
                      <div className="sm:col-span-6">
                        <p className="text-sm font-semibold capitalize">{agent}</p>
                        <p className="text-xs text-stone-500 dark:text-stone-400">{AGENT_HELP[agent]}</p>
                      </div>
                      <div className="sm:col-span-2">
                        <label htmlFor={`a-p-${agent}`} className={label}>
                          Primary model
                        </label>
                        <select id={`a-p-${agent}`} name="primary" defaultValue={cur?.primaryModelId ?? ""} className={input}>
                          <option value="">None (use templates)</option>
                          {models.map((m) => (
                            <option key={m.id} value={m.id}>
                              {providerName.get(m.providerId)} / {m.label || m.model}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="sm:col-span-2">
                        <label htmlFor={`a-f-${agent}`} className={label}>
                          Fallback model
                        </label>
                        <select id={`a-f-${agent}`} name="fallback" defaultValue={cur?.fallbackModelId ?? ""} className={input}>
                          <option value="">None</option>
                          {models.map((m) => (
                            <option key={m.id} value={m.id}>
                              {providerName.get(m.providerId)} / {m.label || m.model}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label htmlFor={`a-t-${agent}`} className={label}>
                          Max tokens
                        </label>
                        <input id={`a-t-${agent}`} name="maxTokens" type="number" min={16} defaultValue={cur?.maxTokens ?? 1500} className={input} />
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <label className="inline-flex items-center gap-2 text-sm">
                          <input type="checkbox" name="enabled" defaultChecked={cur?.enabled ?? true} className="size-4 accent-teal-700" />
                          Enabled
                        </label>
                        <SubmitButton className={btnSecondary}>Save</SubmitButton>
                      </div>
                    </form>
                  </Card>
                );
              })}
            </div>
          )}
        </section>

        <section aria-labelledby="budget-h">
          <Card>
            <CardTitle>
              <span id="budget-h">AI budget</span>
            </CardTitle>
            <p className="mb-4 text-sm text-stone-600 dark:text-stone-300">
              $0 budget = only free providers such as local Ollama are used; agents fall back to templates otherwise.
            </p>
            <dl className="mb-4 grid gap-3 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-stone-500">Spent today</dt>
                <dd className="font-semibold tabular-nums">
                  {usd(spend.todayMicros)} <span className="font-normal text-stone-500">of {usd(org.aiDailyBudgetMicros)}</span>
                </dd>
              </div>
              <div>
                <dt className="text-stone-500">Spent this month</dt>
                <dd className="font-semibold tabular-nums">
                  {usd(spend.monthMicros)} <span className="font-normal text-stone-500">of {usd(org.aiMonthlyBudgetMicros)}</span>
                </dd>
              </div>
            </dl>
            {isOwner ? (
              <form action={saveBudget} className="grid items-end gap-3 sm:grid-cols-3">
                <div>
                  <label htmlFor="b-day" className={label}>
                    Daily limit (USD)
                  </label>
                  <input id="b-day" name="daily" type="number" min={0} step="0.01" defaultValue={org.aiDailyBudgetMicros / 1_000_000} className={input} />
                </div>
                <div>
                  <label htmlFor="b-month" className={label}>
                    Monthly limit (USD)
                  </label>
                  <input id="b-month" name="monthly" type="number" min={0} step="0.01" defaultValue={org.aiMonthlyBudgetMicros / 1_000_000} className={input} />
                </div>
                <SubmitButton className={btnPrimary}>Save budget</SubmitButton>
              </form>
            ) : (
              <p className="text-xs text-stone-500">Only the owner can change the budget.</p>
            )}
          </Card>
        </section>
      </div>
    </>
  );
}
