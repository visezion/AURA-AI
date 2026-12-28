import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import type { Db } from "@/db";
import { playbookItems, type PlaybookItem, type PlaybookKind } from "@/db/schema";

/** Longest text kept for one rule or principle. */
export const MAX_POINT_CHARS = 500;
/** Upper bound for the playbook block added to prompts (characters). */
const MAX_BLOCK_CHARS = 7000;
const MAX_EXAMPLE_CHARS = 600;

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Approved playbook items that apply to a product (its own plus the ones for every product). */
export async function approvedPlaybook(db: Db, organizationId: number, productId: number | null | undefined): Promise<PlaybookItem[]> {
  const scope = productId ? or(eq(playbookItems.productId, productId), isNull(playbookItems.productId)) : isNull(playbookItems.productId);
  return db
    .select()
    .from(playbookItems)
    .where(and(eq(playbookItems.organizationId, organizationId), eq(playbookItems.status, "approved"), scope))
    .orderBy(desc(playbookItems.createdAt))
    .limit(200);
}

/**
 * The owner's playbook as a prompt block, or "" when there is nothing approved. The AI gateway adds it
 * to every call's system prompt, so every agent follows it.
 */
export function formatPlaybook(items: PlaybookItem[]): string {
  if (items.length === 0) return "";
  const of = (kind: PlaybookKind) => items.filter((i) => i.kind === kind);
  const rules = of("rule");
  const principles = of("principle");
  const likes = of("like").slice(0, 3);
  const dislikes = of("dislike").slice(0, 3);

  const out: string[] = [
    "OWNER'S MARKETING PLAYBOOK",
    "The business owner wrote or approved every point below. Follow them in everything you plan, write, score or review. " +
      "If a point conflicts with the output format asked for above, keep the format and honour the point's intent. " +
      "The safety rules above always come first.",
  ];
  let used = out.join("\n").length;
  const push = (line: string) => {
    if (used + line.length + 1 > MAX_BLOCK_CHARS) return false;
    out.push(line);
    used += line.length + 1;
    return true;
  };
  if (rules.length) {
    push("\nRules (always follow):");
    for (const r of rules) if (!push(`- ${clip(r.text, MAX_POINT_CHARS)}`)) break;
  }
  if (principles.length) {
    push("\nMarketing principles (apply them where they fit):");
    for (const p of principles) if (!push(`- ${clip(p.text, MAX_POINT_CHARS)}${p.detail ? ` (${clip(p.detail, 200)})` : ""}`)) break;
  }
  if (likes.length) {
    push("\nPosts the owner loved. Copy their tone, structure, length and hook style, never their exact words:");
    for (const l of likes) push(`- [${l.detail || "post"}] """${clip(l.text, MAX_EXAMPLE_CHARS)}"""`);
  }
  if (dislikes.length) {
    push("\nPosts the owner disliked. Never write like these:");
    for (const d of dislikes) push(`- [${d.detail || "post"}] """${clip(d.text, MAX_EXAMPLE_CHARS)}"""`);
  }
  return out.join("\n");
}

export async function playbookPromptBlock(db: Db, organizationId: number, productId: number | null | undefined): Promise<string> {
  return formatPlaybook(await approvedPlaybook(db, organizationId, productId));
}

/* ---------------------------- teach by talking ---------------------------- */

const LEAD = String.raw`^\s*(?:please\s+|aura[,:]?\s+|hey\s+aura[,:]?\s+)?`;
/** "remember …", "from now on …", "keep in mind …": a colon or comma is optional. */
const SOFT_RE = new RegExp(
  LEAD + String.raw`(?:always\s+remember|remember|keep\s+in\s+mind|from\s+now\s+on)(?:\s+(?:that|this))?\s*[:,\-–—]?\s+(.+)$`,
  "is",
);
/** "rule: …", "new rule: …", "note: …": only with a colon, so "note the time is wrong" is not a rule. */
const HARD_RE = new RegExp(LEAD + String.raw`(?:new\s+rule|rule|note)\s*:\s*(.+)$`, "is");

/**
 * When a Talk message teaches Aura something ("remember: we never use discounts in headlines"),
 * returns the rule text. "From now on, …" keeps its meaning, so the phrase stays in the rule.
 * Questions ("remember when we posted…?") are not rules.
 */
export function ruleFromMessage(message: string): string | null {
  if (message.trim().endsWith("?")) return null;
  const m = SOFT_RE.exec(message) ?? HARD_RE.exec(message);
  if (!m) return null;
  const fromNowOn = new RegExp(LEAD + String.raw`from\s+now\s+on`, "i").test(message);
  let rule = m[1].trim().replace(/^(?:that|to)\s+/i, "");
  if (rule.length < 3) return null;
  rule = rule.charAt(0).toUpperCase() + rule.slice(1);
  if (fromNowOn && !/^always|^never/i.test(rule)) rule = `From now on, ${rule.charAt(0).toLowerCase()}${rule.slice(1)}`;
  return clip(rule, MAX_POINT_CHARS);
}

/** Saves an owner rule (approved straight away). Returns null when the same rule already exists. */
export async function addRule(
  db: Db,
  input: { organizationId: number; productId?: number | null; text: string; createdBy?: string; userId?: number | null },
): Promise<PlaybookItem | null> {
  const text = clip(input.text, MAX_POINT_CHARS);
  if (!text) return null;
  const [dupe] = await db
    .select({ id: playbookItems.id })
    .from(playbookItems)
    .where(
      and(
        eq(playbookItems.organizationId, input.organizationId),
        eq(playbookItems.kind, "rule"),
        input.productId ? eq(playbookItems.productId, input.productId) : isNull(playbookItems.productId),
        sql`lower(${playbookItems.text}) = lower(${text})`,
      ),
    )
    .limit(1);
  if (dupe) return null;
  const [row] = await db
    .insert(playbookItems)
    .values({
      organizationId: input.organizationId,
      productId: input.productId ?? null,
      kind: "rule",
      status: "approved",
      text,
      createdBy: input.createdBy ?? "user",
      createdByUserId: input.userId ?? null,
    })
    .returning();
  return row;
}
