ALTER TABLE "workspace_payments" ADD COLUMN "quote" jsonb;--> statement-breakpoint
ALTER TABLE "workspace_payments" ADD COLUMN "quote_expires_at" timestamp with time zone;