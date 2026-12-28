CREATE TABLE "playbook_items" (
	"id" serial PRIMARY KEY NOT NULL,
	"organization_id" integer NOT NULL,
	"product_id" integer,
	"source_id" integer,
	"post_id" integer,
	"kind" text NOT NULL,
	"status" text DEFAULT 'approved' NOT NULL,
	"text" text NOT NULL,
	"detail" text DEFAULT '' NOT NULL,
	"created_by" text DEFAULT 'user' NOT NULL,
	"created_by_user_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "teach_sources" (
	"id" serial PRIMARY KEY NOT NULL,
	"organization_id" integer NOT NULL,
	"product_id" integer,
	"type" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"url" text DEFAULT '' NOT NULL,
	"file_name" text DEFAULT '' NOT NULL,
	"file_size" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"error" text DEFAULT '' NOT NULL,
	"chars" integer DEFAULT 0 NOT NULL,
	"point_count" integer DEFAULT 0 NOT NULL,
	"created_by_user_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "playbook_items" ADD CONSTRAINT "playbook_items_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "playbook_items" ADD CONSTRAINT "playbook_items_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "playbook_items" ADD CONSTRAINT "playbook_items_source_id_teach_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."teach_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "playbook_items" ADD CONSTRAINT "playbook_items_post_id_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."posts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "teach_sources" ADD CONSTRAINT "teach_sources_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "teach_sources" ADD CONSTRAINT "teach_sources_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "playbook_items_org_idx" ON "playbook_items" USING btree ("organization_id","status","kind");--> statement-breakpoint
CREATE INDEX "playbook_items_source_idx" ON "playbook_items" USING btree ("source_id");--> statement-breakpoint
CREATE INDEX "teach_sources_org_idx" ON "teach_sources" USING btree ("organization_id","created_at");--> statement-breakpoint
-- New tenant tables: same row-level security as every table with an organization_id (see 0006_rls.sql).
ALTER TABLE "teach_sources" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP POLICY IF EXISTS aura_tenant_isolation ON "teach_sources";--> statement-breakpoint
CREATE POLICY aura_tenant_isolation ON "teach_sources" TO aura_app USING (aura_tenant_ok(organization_id)) WITH CHECK (aura_tenant_ok(organization_id));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "teach_sources" TO aura_app;--> statement-breakpoint
GRANT USAGE, SELECT ON SEQUENCE "teach_sources_id_seq" TO aura_app;--> statement-breakpoint
ALTER TABLE "playbook_items" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP POLICY IF EXISTS aura_tenant_isolation ON "playbook_items";--> statement-breakpoint
CREATE POLICY aura_tenant_isolation ON "playbook_items" TO aura_app USING (aura_tenant_ok(organization_id)) WITH CHECK (aura_tenant_ok(organization_id));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "playbook_items" TO aura_app;--> statement-breakpoint
GRANT USAGE, SELECT ON SEQUENCE "playbook_items_id_seq" TO aura_app;
