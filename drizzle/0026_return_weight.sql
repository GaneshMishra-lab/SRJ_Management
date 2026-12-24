CREATE TABLE "item_weight_change" (
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"date" timestamp NOT NULL,
	"item" uuid NOT NULL,
	"against_bill" uuid,
	"old_gross" numeric(12, 3),
	"old_net" numeric(12, 3),
	"new_gross" numeric(12, 3) NOT NULL,
	"new_net" numeric(12, 3) NOT NULL,
	"reason" text
);
--> statement-breakpoint
ALTER TABLE "item_sale" ADD COLUMN "tag_weight" numeric(12, 3);--> statement-breakpoint
ALTER TABLE "item_weight_change" ADD CONSTRAINT "item_weight_change_item_item_stock_id_fk" FOREIGN KEY ("item") REFERENCES "public"."item_stock"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_weight_change" ADD CONSTRAINT "item_weight_change_against_bill_item_sale_bill_id_fk" FOREIGN KEY ("against_bill") REFERENCES "public"."item_sale_bill"("id") ON DELETE no action ON UPDATE no action;