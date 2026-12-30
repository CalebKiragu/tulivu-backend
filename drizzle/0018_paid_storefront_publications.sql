CREATE TABLE "paid_storefront_publications" (
	"reference" text PRIMARY KEY NOT NULL,
	"business_id" text NOT NULL,
	"revision" integer NOT NULL,
	"requested_by" text NOT NULL,
	"status" text DEFAULT 'waiting' NOT NULL
);
--> statement-breakpoint
ALTER TABLE "paid_storefront_publications" ADD CONSTRAINT "paid_storefront_publications_reference_workspace_payments_reference_fk" FOREIGN KEY ("reference") REFERENCES "public"."workspace_payments"("reference") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paid_storefront_publications" ADD CONSTRAINT "paid_storefront_publications_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;