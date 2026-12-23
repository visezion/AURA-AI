export type NextStepInput = {
  isAdmin: boolean;
  /** number of configured AI providers; null while unknown or not readable */
  providers: number | null;
  productCount: number | null;
  /** products (of the first few) that have at least one knowledge source; null while unknown */
  productsWithSources: number | null;
  firstProductId?: string;
  /** active publishing channels; null while unknown */
  channels: number | null;
  campaigns: number | null;
};

export type NextStep = { key: string; label: string; to: string; done: boolean | null };

/** Checklist derived only from real workspace state. `done: null` means "not known yet". */
export function deriveNextSteps(i: NextStepInput): NextStep[] {
  const steps: NextStep[] = [];
  if (i.isAdmin) steps.push({ key: "provider", label: "Connect AI provider", to: "/settings/connections", done: i.providers === null ? null : i.providers > 0 });
  steps.push({
    key: "knowledge",
    label: "Add knowledge sources",
    to: i.firstProductId ? `/products/${encodeURIComponent(i.firstProductId)}` : "/products",
    done: i.productCount === 0 ? false : i.productsWithSources === null ? null : i.productsWithSources > 0,
  });
  if (i.isAdmin) steps.push({ key: "channel", label: "Connect a publishing account", to: "/settings/channels", done: i.channels === null ? null : i.channels > 0 });
  steps.push({ key: "campaign", label: "Create a campaign", to: "/campaigns?new=1", done: i.campaigns === null ? null : i.campaigns > 0 });
  return steps;
}
