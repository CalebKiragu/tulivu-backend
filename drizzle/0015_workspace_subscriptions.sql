CREATE TABLE "workspace_subscriptions" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"checkout_reference" text NOT NULL,
	"email" text NOT NULL,
	"plan_code" text NOT NULL,
	"subscription_code" text,
	"amount_minor" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"status_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_subscriptions_checkout_reference_unique" UNIQUE("checkout_reference"),
	CONSTRAINT "workspace_subscriptions_email_unique" UNIQUE("email"),
	CONSTRAINT "workspace_subscriptions_subscription_code_unique" UNIQUE("subscription_code")
);
--> statement-breakpoint
ALTER TABLE "workspace_subscriptions" ADD CONSTRAINT "workspace_subscriptions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_subscriptions" ADD CONSTRAINT "workspace_subscriptions_checkout_reference_workspace_payments_reference_fk" FOREIGN KEY ("checkout_reference") REFERENCES "public"."workspace_payments"("reference") ON DELETE restrict ON UPDATE no action;