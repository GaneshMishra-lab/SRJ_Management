ALTER TABLE "supplier_return_use" ALTER COLUMN "bill" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "supplier_return_use" ADD COLUMN "date" timestamp;--> statement-breakpoint
ALTER TABLE "supplier_return_use" ADD COLUMN "mode" text;--> statement-breakpoint
ALTER TABLE "supplier_return_use" ADD COLUMN "amt" numeric(14, 2);--> statement-breakpoint
ALTER TABLE "supplier_return_use" ADD COLUMN "metal_weight" numeric(12, 3);--> statement-breakpoint
ALTER TABLE "supplier_return_use" ADD COLUMN "standard" text;