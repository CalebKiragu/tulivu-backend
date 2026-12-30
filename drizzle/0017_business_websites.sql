CREATE TABLE "business_websites" (
	"business_id" text PRIMARY KEY NOT NULL,
	"hostname" text NOT NULL,
	"url" text NOT NULL,
	"token" text NOT NULL,
	"verified_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "business_websites" ADD CONSTRAINT "business_websites_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;