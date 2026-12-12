import "server-only";
import { eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { bill, itemPurchased, itemStock } from "@/db/schema/sales";
import { dateOnly, istDate, parseDbDate } from "@/lib/format";
import { UserError } from "@/lib/form";

// Stock cannot move before it exists: a purchased item is not put in stock before the day of its
// bill, and a piece is not sold, sent out or melted before the day it went into stock. Days are
// compared on the shop's calendar, so anything on the same day is allowed.
export const shopDay = (value: string) => istDate(parseDbDate(value));

export function notBefore(date: string, earliest: string | null | undefined, message: (day: string) => string) {
  if (earliest && shopDay(date) < shopDay(earliest)) throw new UserError(message(dateOnly(earliest)));
}

// The first day each piece could leave the shop: the later of the day it was put in stock and the
// day of its purchase bill (older records may have been put in stock with a date before the bill).
export async function piecesInStockFrom(executor: Pick<typeof db, "select">, stockIds: string[]) {
  if (stockIds.length === 0) return [];
  const rows = await executor
    .select({ id: itemStock.id, label: itemStock.label, stocked: itemStock.date, billed: bill.date })
    .from(itemStock)
    .leftJoin(itemPurchased, eq(itemStock.item, itemPurchased.id))
    .leftJoin(bill, eq(itemPurchased.bill, bill.id))
    .where(inArray(itemStock.id, stockIds));
  return rows.map((row) => {
    const days = [row.stocked, row.billed].filter((d): d is string => !!d);
    const from = days.sort((a, b) => shopDay(a).localeCompare(shopDay(b))).at(-1) ?? null;
    return { id: row.id, label: row.label, from };
  });
}

// Throws if any of these pieces was not yet in stock on `date`.
export async function checkPiecesInStockOn(executor: Pick<typeof db, "select">, stockIds: string[], date: string) {
  for (const piece of await piecesInStockFrom(executor, stockIds)) {
    const name = piece.label == null ? "This piece" : `Piece #${piece.label}`;
    notBefore(date, piece.from, (day) => `${name} came into stock on ${day}. Choose that day or a later one.`);
  }
}

// Of a lot's balance now and on an earlier day, the smaller: what can still be taken out on that day.
export function lesserLot<T extends { weight: number; pieces: number }>(now: T | undefined, then: T | undefined) {
  if (!now || !then) return undefined;
  return { ...now, weight: Math.min(now.weight, then.weight), pieces: Math.min(now.pieces, then.pieces) };
}
