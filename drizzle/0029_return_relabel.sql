CREATE TABLE "item_label_change" (
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"date" timestamp NOT NULL,
	"item" uuid NOT NULL,
	"against_bill" uuid NOT NULL,
	"old_label" integer NOT NULL,
	"new_label" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "item_sale" ADD COLUMN "sold_label" integer;--> statement-breakpoint
ALTER TABLE "item_label_change" ADD CONSTRAINT "item_label_change_item_item_stock_id_fk" FOREIGN KEY ("item") REFERENCES "public"."item_stock"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_label_change" ADD CONSTRAINT "item_label_change_against_bill_item_sale_bill_id_fk" FOREIGN KEY ("against_bill") REFERENCES "public"."item_sale_bill"("id") ON DELETE no action ON UPDATE no action;