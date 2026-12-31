CREATE TABLE "old_metal_out" (
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"date" timestamp NOT NULL,
	"metal" text NOT NULL,
	"book" numeric(12, 3) NOT NULL,
	"melted" numeric(12, 3) NOT NULL,
	"short" numeric(12, 3) NOT NULL,
	"langdi_entry" uuid,
	"created_by" integer
);
--> statement-breakpoint
ALTER TABLE "old_metal_out" ADD CONSTRAINT "old_metal_out_langdi_entry_langdi_ledger_id_fk" FOREIGN KEY ("langdi_entry") REFERENCES "public"."langdi_ledger"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "old_metal_out" ADD CONSTRAINT "old_metal_out_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;