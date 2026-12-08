CREATE TABLE "admin_updates" (
	"id" text PRIMARY KEY NOT NULL,
	"actor_id" text,
	"subject" text NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD COLUMN "update_id" text;--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD COLUMN "updates" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "admin_updates" ADD CONSTRAINT "admin_updates_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_update_id_admin_updates_id_fk" FOREIGN KEY ("update_id") REFERENCES "public"."admin_updates"("id") ON DELETE cascade ON UPDATE no action;