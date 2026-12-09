CREATE TABLE "google_ads_connections" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"credential_id" text NOT NULL,
	"refresh_token" text NOT NULL,
	"customer_id" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "google_ads_connections" ADD CONSTRAINT "google_ads_connections_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;