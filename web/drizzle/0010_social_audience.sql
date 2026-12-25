CREATE TABLE "social_audience" (
	"id" serial PRIMARY KEY NOT NULL,
	"organization_id" integer NOT NULL,
	"connector_id" integer NOT NULL,
	"channel" text NOT NULL,
	"account" text DEFAULT '' NOT NULL,
	"day" date NOT NULL,
	"followers" integer NOT NULL,
	"following" integer,
	"posts" integer,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "social_audience" ADD CONSTRAINT "social_audience_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "social_audience" ADD CONSTRAINT "social_audience_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "social_audience_connector_day_uq" ON "social_audience" USING btree ("connector_id","day");--> statement-breakpoint
CREATE INDEX "social_audience_org_idx" ON "social_audience" USING btree ("organization_id","day");--> statement-breakpoint
-- New tenant table: same row-level security as every table with an organization_id (see 0006_rls.sql).
ALTER TABLE "social_audience" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP POLICY IF EXISTS aura_tenant_isolation ON "social_audience";--> statement-breakpoint
CREATE POLICY aura_tenant_isolation ON "social_audience" TO aura_app USING (aura_tenant_ok(organization_id)) WITH CHECK (aura_tenant_ok(organization_id));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "social_audience" TO aura_app;--> statement-breakpoint
GRANT USAGE, SELECT ON SEQUENCE "social_audience_id_seq" TO aura_app;
