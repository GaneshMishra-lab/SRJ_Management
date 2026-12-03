CREATE TABLE "sale_return" (
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"date" timestamp,
	"line" uuid NOT NULL,
	"from_bill" uuid NOT NULL,
	"against_bill" uuid NOT NULL,
	"customer" uuid,
	"amt" numeric(14, 2) NOT NULL,
	"gst" numeric(14, 2) NOT NULL,
	CONSTRAINT "sale_return_line_unique" UNIQUE("line")
);
--> statement-breakpoint
ALTER TABLE "loan_entry" ADD COLUMN "return_bill" uuid;--> statement-breakpoint
ALTER TABLE "item_repairing_payment" ADD COLUMN "return_bill" uuid;--> statement-breakpoint
ALTER TABLE "item_sale_details" ADD COLUMN "return_bill" uuid;--> statement-breakpoint
ALTER TABLE "sale_return" ADD CONSTRAINT "sale_return_line_item_sale_id_fk" FOREIGN KEY ("line") REFERENCES "public"."item_sale"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sale_return" ADD CONSTRAINT "sale_return_from_bill_item_sale_bill_id_fk" FOREIGN KEY ("from_bill") REFERENCES "public"."item_sale_bill"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sale_return" ADD CONSTRAINT "sale_return_against_bill_item_sale_bill_id_fk" FOREIGN KEY ("against_bill") REFERENCES "public"."item_sale_bill"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sale_return" ADD CONSTRAINT "sale_return_customer_entity_id_fk" FOREIGN KEY ("customer") REFERENCES "public"."entity"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loan_entry" ADD CONSTRAINT "loan_entry_return_bill_item_sale_bill_id_fk" FOREIGN KEY ("return_bill") REFERENCES "public"."item_sale_bill"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_repairing_payment" ADD CONSTRAINT "item_repairing_payment_return_bill_item_sale_bill_id_fk" FOREIGN KEY ("return_bill") REFERENCES "public"."item_sale_bill"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_sale_details" ADD CONSTRAINT "item_sale_details_return_bill_item_sale_bill_id_fk" FOREIGN KEY ("return_bill") REFERENCES "public"."item_sale_bill"("id") ON DELETE no action ON UPDATE no action;