CREATE TABLE "meta_deletion_receipts" (
	"code" text PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "meta_connections" ADD COLUMN "subject_key" text;--> statement-breakpoint
ALTER TABLE "meta_connections" ADD COLUMN "connected_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "meta_connections_subject_idx" ON "meta_connections" USING btree ("subject_key");