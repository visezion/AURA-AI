import { sql } from "drizzle-orm";
import type { Db } from "./index";
import { campaigns, posts, products } from "./schema";
import { templatePost } from "@/lib/generate";

/** Seeds one example product the first time the database is empty. Facts come from the owner's brief only. */
export async function seedDemo(db: Db): Promise<void> {
  const [{ count }] = await db.select({ count: sql<number>`count(*)::int` }).from(products);
  if (count > 0) return;

  const [mailbridge] = await db
    .insert(products)
    .values({
      slug: "mailbridge",
      name: "MailBridge",
      url: "https://github.com/visezion/mailbridge",
      tagline: "Migrate your emails, not your risks.",
      description:
        "A self-hosted web app that converts Outlook data for Thunderbird and checks the result against the source, reporting anything it could not verify.",
      audience: "IT administrators, managed service providers and universities leaving Outlook",
      tone: "professional, trustworthy, technical",
    })
    .onConflictDoNothing()
    .returning();
  if (!mailbridge) return;

  const today = new Date();
  const inDays = (n: number) => new Date(today.getTime() + n * 86_400_000);
  const [campaign] = await db
    .insert(campaigns)
    .values({
      productId: mailbridge.id,
      name: "Leaving Outlook without losing track of anything",
      goal: "Repository visits and installation-guide clicks",
      channels: ["linkedin", "x", "blog"],
      startDate: inDays(0).toISOString().slice(0, 10),
      endDate: inDays(14).toISOString().slice(0, 10),
      status: "active",
    })
    .returning();

  await db.insert(posts).values([
    {
      productId: mailbridge.id,
      campaignId: campaign.id,
      channel: "linkedin",
      body: templatePost(mailbridge, "linkedin", "problem"),
      source: "template",
      status: "scheduled",
      scheduledAt: atNine(inDays(1)),
    },
    {
      productId: mailbridge.id,
      campaignId: campaign.id,
      channel: "x",
      body: templatePost(mailbridge, "x", "introduce"),
      source: "template",
      status: "scheduled",
      scheduledAt: atNine(inDays(3)),
    },
    {
      productId: mailbridge.id,
      campaignId: campaign.id,
      channel: "blog",
      body: templatePost(mailbridge, "blog", "how-it-works"),
      source: "template",
      status: "draft",
    },
  ]);
}

function atNine(d: Date): Date {
  const c = new Date(d);
  c.setHours(9, 0, 0, 0);
  return c;
}
