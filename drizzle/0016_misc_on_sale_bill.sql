CREATE TABLE "item_sale_misc" (
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bill" uuid NOT NULL,
	"item" uuid NOT NULL,
	"qty" numeric(14, 3) NOT NULL,
	"unit_price" numeric(14, 2) NOT NULL,
	"amt" numeric(14, 2) NOT NULL
);
--> statement-breakpoint
ALTER TABLE "misc_trade" ALTER COLUMN "qty" SET DATA TYPE numeric(14, 3);--> statement-breakpoint
ALTER TABLE "item_sale_misc" ADD CONSTRAINT "item_sale_misc_bill_item_sale_bill_id_fk" FOREIGN KEY ("bill") REFERENCES "public"."item_sale_bill"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_sale_misc" ADD CONSTRAINT "item_sale_misc_item_misc_item_id_fk" FOREIGN KEY ("item") REFERENCES "public"."misc_item"("id") ON DELETE no action ON UPDATE no action;