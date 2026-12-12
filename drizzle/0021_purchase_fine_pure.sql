ALTER TABLE "bill" ADD COLUMN "fine_pure" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "bill" ADD COLUMN "fine_adjustment" numeric(12, 3);