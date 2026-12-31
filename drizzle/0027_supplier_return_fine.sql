CREATE TABLE "supplier_return_use" (
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"supplier_return" uuid NOT NULL,
	"bill" uuid NOT NULL,
	"fine" numeric(12, 3) NOT NULL,
	"labour" numeric(14, 2) NOT NULL
);
--> statement-breakpoint
ALTER TABLE "bill" ADD COLUMN "return_fine" numeric(12, 3);--> statement-breakpoint
ALTER TABLE "bill" ADD COLUMN "return_labour" numeric(14, 2);--> statement-breakpoint
ALTER TABLE "supplier_return" ADD COLUMN "net_weight" numeric(12, 3);--> statement-breakpoint
ALTER TABLE "supplier_return" ADD COLUMN "melting" numeric(7, 3);--> statement-breakpoint
ALTER TABLE "supplier_return" ADD COLUMN "wastage" numeric(7, 3);--> statement-breakpoint
ALTER TABLE "supplier_return" ADD COLUMN "labour" numeric(14, 2);--> statement-breakpoint
ALTER TABLE "supplier_return" ADD COLUMN "labour_back" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "supplier_return_use" ADD CONSTRAINT "supplier_return_use_supplier_return_supplier_return_id_fk" FOREIGN KEY ("supplier_return") REFERENCES "public"."supplier_return"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_return_use" ADD CONSTRAINT "supplier_return_use_bill_bill_id_fk" FOREIGN KEY ("bill") REFERENCES "public"."bill"("id") ON DELETE no action ON UPDATE no action;