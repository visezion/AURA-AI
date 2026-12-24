import type { Db } from "@/db";
import type { Channel, Product } from "@/db/schema";
import { runAI } from "@/server/ai/gateway";
import { ANGLE_LABELS, CHANNEL_LABELS, CHANNEL_LIMITS, clamp, templatePost, type Angle, type Generated } from "./copy";

export * from "./copy";

/** @deprecated AI availability now depends on the organisation's AI settings. */
export function aiConfigured(): boolean {
  return false;
}

/**
 * Writes one post. With an organisation context it asks the organisation's content model
 * (through the budget-controlled gateway); otherwise, or if AI is unavailable, it uses a template.
 */
export async function generatePost(
  product: Product,
  channel: Channel,
  angle: Angle,
  ctx?: { db: Db; organizationId: number; facts?: string },
): Promise<Generated> {
  if (ctx) {
    const facts = ctx.facts ?? [
      `Name: ${product.name}`,
      product.tagline && `Tagline: ${product.tagline}`,
      product.description && `Description: ${product.description}`,
      product.audience && `Audience: ${product.audience}`,
      product.url && `Link: ${product.url}`,
    ]
      .filter(Boolean)
      .join("\n");
    const res = await runAI(ctx.db, {
      organizationId: ctx.organizationId,
      agent: "content",
      productId: product.id,
      purpose: `draft ${channel} post`,
      system:
        "You write marketing copy. Use ONLY the facts provided. Never invent statistics, customers, testimonials, " +
        "awards, prices or comparisons. Output only the post text.",
      prompt:
        `<facts>
${facts}
</facts>

Write one ${CHANNEL_LABELS[channel]} post. Angle: ${ANGLE_LABELS[angle]}. ` +
        `Tone: ${product.tone}. Hard limit: ${CHANNEL_LIMITS[channel]} characters.` +
        (channel === "email" ? " Start with a line 'Subject: ...'." : "") +
        (channel === "blog" ? " Start with a title line, then a short outline with headings." : ""),
      maxTokens: 900,
    });
    if (res.ok && res.data.trim()) return { body: clamp(res.data.trim(), CHANNEL_LIMITS[channel]), source: "ai" };
  }
  return { body: templatePost(product, channel, angle), source: "template" };
}

