ALTER TABLE "storefronts" ADD COLUMN "hostname_slug" text;--> statement-breakpoint
ALTER TABLE "storefronts" ADD COLUMN "hostname_key" text;--> statement-breakpoint
ALTER TABLE "storefronts" ADD CONSTRAINT "storefronts_hostname_slug_unique" UNIQUE("hostname_slug");--> statement-breakpoint
ALTER TABLE "storefronts" ADD CONSTRAINT "storefronts_hostname_key_unique" UNIQUE("hostname_key");