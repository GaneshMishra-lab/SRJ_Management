CREATE TABLE "supplier_fine_entry" (
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"date" timestamp,
	"supplier" uuid NOT NULL,
	"metal" text NOT NULL,
	"standard" text NOT NULL,
	"type" text NOT NULL,
	"weight" numeric(12, 3) NOT NULL,
	"mode" text NOT NULL,
	"bill_payment" uuid,
	"note" text
);
--> statement-breakpoint
ALTER TABLE "loan_entry" ADD COLUMN "bill_payment" uuid;--> statement-breakpoint
ALTER TABLE "bill" ADD COLUMN "labour" numeric(14, 2);--> statement-breakpoint
ALTER TABLE "bill" ADD COLUMN "fine_paid" numeric(12, 3);--> statement-breakpoint
ALTER TABLE "bill_payment" ADD COLUMN "fine_credit" numeric(12, 3);--> statement-breakpoint
ALTER TABLE "supplier_fine_entry" ADD CONSTRAINT "supplier_fine_entry_supplier_entity_id_fk" FOREIGN KEY ("supplier") REFERENCES "public"."entity"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_fine_entry" ADD CONSTRAINT "supplier_fine_entry_bill_payment_bill_payment_id_fk" FOREIGN KEY ("bill_payment") REFERENCES "public"."bill_payment"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loan_entry" ADD CONSTRAINT "loan_entry_bill_payment_bill_payment_id_fk" FOREIGN KEY ("bill_payment") REFERENCES "public"."bill_payment"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Existing bills move to two balances. A rate of 0 meant the rate was not fixed yet.
UPDATE "bill" SET "rate" = NULL WHERE "rate" = 0;--> statement-breakpoint
-- What each metal payment took off the fine owed, in the bill's own standard. Langdi was already
-- counted in it; fine bullion is converted from the standard it was given in.
UPDATE "bill_payment" p SET "fine_credit" = CASE
    WHEN p."mode" = 'langdi' THEN p."fine_weight"
    ELSE round(p."fine_weight"
      * (CASE p."standard" WHEN '999' THEN 99.9 WHEN '100' THEN 100 ELSE 99.5 END)
      / (CASE b."standard" WHEN '999' THEN 99.9 WHEN '100' THEN 100 ELSE 99.5 END), 3)
  END
  FROM "bill" b WHERE b."id" = p."bill" AND p."mode" IN ('fine', 'langdi');--> statement-breakpoint
UPDATE "bill" b SET "fine_paid" = coalesce((SELECT sum(p."fine_credit") FROM "bill_payment" p WHERE p."bill" = b."id"), 0);--> statement-breakpoint
-- Labour is what the bill came to beyond its fine, so that bill_amt stays exactly as it was.
UPDATE "bill" SET "labour" = round(coalesce("bill_amt", 0) - coalesce("fine", 0) * coalesce("rate", 0), 2);--> statement-breakpoint
UPDATE "bill" b SET
  "bill_amt" = round(b."labour" + coalesce(b."fine", 0) * coalesce(b."rate", 0), 2),
  "paid_amt" = round(coalesce((SELECT sum(p."amt") FROM "bill_payment" p WHERE p."bill" = b."id" AND p."fine_credit" IS NULL), 0)
    + b."fine_paid" * coalesce(b."rate", 0), 2);
