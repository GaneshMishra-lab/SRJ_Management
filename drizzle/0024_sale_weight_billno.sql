CREATE TABLE "bill_counter" (
	"series" text NOT NULL,
	"fin_year" text NOT NULL,
	"last" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "entity" ADD COLUMN "address" text;--> statement-breakpoint
ALTER TABLE "entity" ADD COLUMN "gstin" text;--> statement-breakpoint
ALTER TABLE "entity" ADD COLUMN "pan" text;--> statement-breakpoint
ALTER TABLE "item_sale" ADD COLUMN "sold_weight" numeric(12, 3);--> statement-breakpoint
ALTER TABLE "item_sale_bill" ADD COLUMN "bill_series" text;--> statement-breakpoint
ALTER TABLE "item_sale_bill" ADD COLUMN "fin_year" text;--> statement-breakpoint
ALTER TABLE "item_sale_bill" ADD COLUMN "bill_no" integer;--> statement-breakpoint
CREATE UNIQUE INDEX "bill_counter_series_year_uq" ON "bill_counter" USING btree ("series","fin_year");--> statement-breakpoint
CREATE UNIQUE INDEX "item_sale_bill_no_uq" ON "item_sale_bill" USING btree ("bill_series","fin_year","bill_no");--> statement-breakpoint
WITH ist AS (
  SELECT id, created_at, coalesce(date, created_at) + interval '5 hours 30 minutes' AS at,
         CASE WHEN gst_pct IS NOT NULL THEN 'tax' ELSE 'estimate' END AS series
    FROM item_sale_bill
), fy AS (
  SELECT id, created_at, at, series,
         CASE WHEN extract(month FROM at) >= 4
              THEN extract(year FROM at)::int || '-' || lpad(((extract(year FROM at)::int + 1) % 100)::text, 2, '0')
              ELSE (extract(year FROM at)::int - 1) || '-' || lpad((extract(year FROM at)::int % 100)::text, 2, '0') END AS fin_year
    FROM ist
)
UPDATE item_sale_bill b SET bill_series = fy.series, fin_year = fy.fin_year,
       bill_no = n.no
  FROM fy JOIN (SELECT id, row_number() OVER (PARTITION BY series, fin_year ORDER BY at, created_at, id)::int AS no FROM fy) n ON n.id = fy.id
 WHERE b.id = fy.id;
--> statement-breakpoint
INSERT INTO bill_counter (series, fin_year, last)
SELECT bill_series, fin_year, max(bill_no) FROM item_sale_bill WHERE bill_no IS NOT NULL GROUP BY 1, 2;
