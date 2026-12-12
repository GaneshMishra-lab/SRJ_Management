ALTER TABLE "item_sale_bill" ADD COLUMN "gst_pct" numeric(7, 3);--> statement-breakpoint
UPDATE "item_sale_bill" b SET "gst_pct" = 3 WHERE EXISTS (SELECT 1 FROM "item_sale" s WHERE s."bill" = b."id" AND coalesce(s."gst", 0) > 0);
