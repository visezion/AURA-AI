import {
  boolean,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  date,
  uniqueIndex,
  index,
} from "drizzle-orm/pg-core";

export const CHANNELS = ["x", "linkedin", "instagram", "facebook", "email", "blog"] as const;
export type Channel = (typeof CHANNELS)[number];

export const POST_STATUSES = ["draft", "scheduled", "published"] as const;
export type PostStatus = (typeof POST_STATUSES)[number];

export const CAMPAIGN_STATUSES = ["planned", "active", "done"] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const products = pgTable("products", {
  id: serial("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  url: text("url").notNull().default(""),
  tagline: text("tagline").notNull().default(""),
  description: text("description").notNull().default(""),
  audience: text("audience").notNull().default(""),
  tone: text("tone").notNull().default("professional"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const campaigns = pgTable(
  "campaigns",
  {
    id: serial("id").primaryKey(),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    goal: text("goal").notNull().default(""),
    channels: text("channels").array().notNull().default([]),
    startDate: date("start_date"),
    endDate: date("end_date"),
    status: text("status").$type<CampaignStatus>().notNull().default("planned"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("campaigns_product_idx").on(t.productId)],
);

export const posts = pgTable(
  "posts",
  {
    id: serial("id").primaryKey(),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    campaignId: integer("campaign_id").references(() => campaigns.id, { onDelete: "set null" }),
    channel: text("channel").$type<Channel>().notNull(),
    body: text("body").notNull(),
    status: text("status").$type<PostStatus>().notNull().default("draft"),
    source: text("source").$type<"manual" | "template" | "ai">().notNull().default("manual"),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("posts_product_idx").on(t.productId),
    index("posts_status_scheduled_idx").on(t.status, t.scheduledAt),
  ],
);

export const leads = pgTable(
  "leads",
  {
    id: serial("id").primaryKey(),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    name: text("name").notNull().default(""),
    consent: boolean("consent").notNull().default(false),
    source: text("source").notNull().default("landing"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("leads_product_email_uq").on(t.productId, t.email)],
);

export type Product = typeof products.$inferSelect;
export type Campaign = typeof campaigns.$inferSelect;
export type Post = typeof posts.$inferSelect;
export type Lead = typeof leads.$inferSelect;
