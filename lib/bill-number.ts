import "server-only";
import { sql } from "drizzle-orm";
import { billCounter } from "@/db/schema/sales";
import type { Tx } from "@/lib/entities";
import { istDate, parseDbDate } from "@/lib/format";

// Printed sale bill numbers. A bill with GST is a Tax Invoice ("tax"), one without an estimate
// ("estimate"); each series starts again at 1 every financial year (April to March, Indian time).

export type BillSeries = "tax" | "estimate";

export const seriesFor = (gstPct: number | null | undefined): BillSeries => (gstPct ? "tax" : "estimate");

// The financial year a bill dated `date` falls in, e.g. "2026-27".
export function finYearOf(date: string | Date) {
  const [year, month] = istDate(parseDbDate(date)).split("-").map(Number);
  const start = month >= 4 ? year : year - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}

// The next number in a series and year. One statement, so two bills saved together never get
// the same number; inside the bill's transaction, a bill that fails gives its number back.
export async function nextBillNo(tx: Tx, series: BillSeries, finYear: string) {
  const [row] = await tx.insert(billCounter).values({ series, finYear, last: 1 })
    .onConflictDoUpdate({ target: [billCounter.series, billCounter.finYear], set: { last: sql`${billCounter.last} + 1` } })
    .returning({ last: billCounter.last });
  return row.last;
}

// As printed: "2026-27/12", or the bill book page's own number once one is written down.
export const billNoLabel = (bill: { finYear: string | null; billNo: number | null; bookNo?: string | null }) =>
  bill.bookNo || (bill.billNo ? `${bill.finYear}/${bill.billNo}` : "-");
