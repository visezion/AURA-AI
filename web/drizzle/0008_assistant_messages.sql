CREATE TABLE "assistant_messages" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"organization_id" integer NOT NULL,
	"user_id" integer NOT NULL,
	"role" text NOT NULL,
	"content" text NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "assistant_messages" ADD CONSTRAINT "assistant_messages_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_messages" ADD CONSTRAINT "assistant_messages_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "assistant_messages_user_idx" ON "assistant_messages" USING btree ("organization_id","user_id","created_at");--> statement-breakpoint
-- New tenant table: same row-level security as every table with an organization_id (see 0006_rls.sql).
ALTER TABLE "assistant_messages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP POLICY IF EXISTS aura_tenant_isolation ON "assistant_messages";--> statement-breakpoint
CREATE POLICY aura_tenant_isolation ON "assistant_messages" TO aura_app USING (aura_tenant_ok(organization_id)) WITH CHECK (aura_tenant_ok(organization_id));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "assistant_messages" TO aura_app;--> statement-breakpoint
GRANT USAGE, SELECT ON SEQUENCE "assistant_messages_id_seq" TO aura_app;
