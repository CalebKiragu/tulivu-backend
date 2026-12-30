CREATE TABLE "management_invoices" (
	"reference" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"month" text NOT NULL,
	"pricing_version" text NOT NULL,
	"spend_cents" numeric(16, 0) NOT NULL,
	"fee_cents" numeric(16, 0) NOT NULL,
	"sources" jsonb NOT NULL,
	"finalized_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "management_invoices" ADD CONSTRAINT "management_invoices_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "management_invoices_workspace_month_idx" ON "management_invoices" USING btree ("organization_id","month");