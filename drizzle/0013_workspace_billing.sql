CREATE TABLE "workspace_payments" (
	"reference" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"amount_minor" integer NOT NULL,
	"currency" text NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"paid_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "workspace_payments" ADD CONSTRAINT "workspace_payments_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "workspace_payments_organization_idx" ON "workspace_payments" USING btree ("organization_id","created_at");