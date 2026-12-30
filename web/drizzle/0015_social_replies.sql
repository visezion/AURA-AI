CREATE TABLE "social_comments" (
	"id" serial PRIMARY KEY NOT NULL,
	"organization_id" integer NOT NULL,
	"connector_id" integer NOT NULL,
	"channel" text NOT NULL,
	"product_id" integer,
	"post_id" integer,
	"external_id" text NOT NULL,
	"post_external_id" text DEFAULT '' NOT NULL,
	"kind" text NOT NULL,
	"author" text DEFAULT '' NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"rating" integer,
	"url" text,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"commented_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"reply" text DEFAULT '' NOT NULL,
	"reply_external_id" text,
	"reply_url" text,
	"replied_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "social_replies" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "social_comments" ADD CONSTRAINT "social_comments_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "social_comments" ADD CONSTRAINT "social_comments_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "social_comments_connector_ext_uq" ON "social_comments" USING btree ("connector_id","external_id");--> statement-breakpoint
CREATE INDEX "social_comments_org_status_idx" ON "social_comments" USING btree ("organization_id","status","commented_at");--> statement-breakpoint
ALTER TABLE "social_comments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP POLICY IF EXISTS aura_tenant_isolation ON "social_comments";--> statement-breakpoint
CREATE POLICY aura_tenant_isolation ON "social_comments" TO aura_app USING (aura_tenant_ok(organization_id)) WITH CHECK (aura_tenant_ok(organization_id));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "social_comments" TO aura_app;--> statement-breakpoint
GRANT USAGE, SELECT ON SEQUENCE "social_comments_id_seq" TO aura_app;
