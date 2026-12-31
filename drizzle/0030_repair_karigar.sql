CREATE TABLE "karigar_entry" (
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"date" timestamp NOT NULL,
	"karigar" uuid NOT NULL,
	"repair" uuid,
	"type" text NOT NULL,
	"metal" text,
	"weight" numeric(12, 3),
	"melting" numeric(7, 3),
	"wastage" numeric(7, 3),
	"standard" text,
	"fine" numeric(12, 3) DEFAULT 0 NOT NULL,
	"labour" numeric(14, 2) DEFAULT 0 NOT NULL,
	"making" numeric(14, 2),
	"extra" numeric(14, 2),
	"rate" numeric(14, 2),
	"amt" numeric(14, 2),
	"mode" text,
	"note" text
);
--> statement-breakpoint
ALTER TABLE "item_repairing" ADD COLUMN "item" uuid;--> statement-breakpoint
ALTER TABLE "karigar_entry" ADD CONSTRAINT "karigar_entry_karigar_entity_id_fk" FOREIGN KEY ("karigar") REFERENCES "public"."entity"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karigar_entry" ADD CONSTRAINT "karigar_entry_repair_item_repairing_id_fk" FOREIGN KEY ("repair") REFERENCES "public"."item_repairing"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_repairing" ADD CONSTRAINT "item_repairing_item_item_stock_id_fk" FOREIGN KEY ("item") REFERENCES "public"."item_stock"("id") ON DELETE no action ON UPDATE no action;