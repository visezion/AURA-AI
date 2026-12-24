export type Utm = Record<string, string>;

export function slugPart(value: string, max = 60): string {
  return (
    value
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, max) || "x"
  );
}

/** The UTM values AURA chooses for a tracked link. */
export function buildUtm(input: { code: string; channel?: string | null; campaignName?: string | null; productSlug: string }): Utm {
  return {
    utm_source: "aura",
    utm_medium: input.channel ? slugPart(input.channel) : "link",
    utm_campaign: input.campaignName ? slugPart(input.campaignName) : `product-${slugPart(input.productSlug)}`,
    utm_content: input.code,
  };
}

/** Adds missing UTM params and aura_ref to the URL. Existing params are never overwritten. Returns a new URL. */
export function applyUtm(target: URL, utm: Utm, code: string): URL {
  const out = new URL(target.toString());
  const set = (k: string, v: string | undefined) => {
    if (v && !out.searchParams.has(k)) out.searchParams.set(k, v);
  };
  for (const k of ["utm_source", "utm_medium", "utm_campaign", "utm_content"]) set(k, utm[k]);
  set("aura_ref", code);
  return out;
}
