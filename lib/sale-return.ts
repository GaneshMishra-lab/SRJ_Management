import "server-only";
import { and, asc, eq, inArray, isNull, ne, notInArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { lend, lendEntry, loanEntry } from "@/db/schema/finance";
import { cashLedger } from "@/db/schema/ledger";
import {
  itemRepairing,
  itemRepairingPayment,
  itemSale,
  itemSaleBill,
  itemSaleDetails,
  itemStock,
  itemType,
  looseStockLedger,
  saleReturn,
} from "@/db/schema/sales";
import { logAudit } from "@/lib/dal";
import type { Tx } from "@/lib/entities";
import { UserError } from "@/lib/form";
import { dateOnly, inr, istDate, parseDbDate } from "@/lib/format";
import { locationFor, recordCash } from "@/lib/ledger";
import { looseBalances, lotKey, recordLoose } from "@/lib/loose";
import { round2 } from "@/lib/pricing";
import { setPieceWeight, undoReturnWeights } from "@/lib/piece-weight";
import { relabelPiece, undoReturnLabels } from "@/lib/piece-label";
import { heldFor, payDuesFromReturn } from "@/lib/sale-payments";

// A customer bringing back a piece (or a loose line) bought on an earlier bill and taking something
// else on a new one. The earlier bill is left as it was; the piece goes back into stock under the
// next label of its type, and the credit given for it pays, in this order: what is still due on the earlier
// bill, the new bill, anything else the customer owes, and the rest is kept for them (सावकारी) or
// paid back.

// How many days after a bill its pieces can be brought back.
export const RETURN_DAYS = (() => {
  const days = Number(process.env.SALE_RETURN_DAYS);
  return Number.isFinite(days) && days >= 0 ? Math.floor(days) : 90;
})();

// The first day whose bills can still be returned against a bill of `day` (YYYY-MM-DD).
export function firstReturnDay(day: string) {
  const at = new Date(`${day}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() - RETURN_DAYS);
  return at.toISOString().slice(0, 10);
}

export type ExcessTo = "lend" | "cash" | "online";
export const isExcessTo = (value: unknown): value is ExcessTo => value === "lend" || value === "cash" || value === "online";

// The most that can be given back for a line: what was paid for it, that is its amount less its
// share of any discount on its bill.
export function paidForLine(line: { amt: number | null }, bill: { computedAmt: number | null; discount: number | null }) {
  const amt = line.amt ?? 0;
  const computed = bill.computedAmt ?? 0;
  const discount = bill.discount ?? 0;
  if (computed <= 0 || discount <= 0) return round2(amt);
  return round2(amt - (discount * amt) / computed);
}

// The GST in a credit, in proportion to the line's own GST.
export const gstIn = (credit: number, line: { amt: number | null; gst: number | null }) =>
  (line.amt ?? 0) > 0 ? round2(((line.gst ?? 0) * credit) / (line.amt ?? 0)) : 0;

// The lines that can be brought back against a bill of `day`: on bills of the customer's that are
// not cancelled, dated within the return window and not after `day`, and not returned already
// (other than against bill `againstBill`, being corrected). Misc items (stones) are not returned.
export async function returnableLines(day: string, againstBill?: string) {
  const start = parseDbDate(`${firstReturnDay(day)}T00:00:00+05:30`).toISOString();
  const end = parseDbDate(`${day}T23:59:59.999+05:30`).toISOString();
  const returned = db.select({ line: saleReturn.line }).from(saleReturn)
    .where(againstBill ? ne(saleReturn.againstBill, againstBill) : undefined);
  const rows = await db
    .select({
      lineId: itemSale.id,
      billId: itemSaleBill.id,
      billDate: itemSaleBill.date,
      customerId: itemSaleBill.customer,
      computedAmt: itemSaleBill.computedAmt,
      discount: itemSaleBill.discount,
      due: sql<number>`coalesce(${itemSaleBill.totalAmt}, 0) - coalesce(${itemSaleBill.paidAmt}, 0)`.mapWith(Number),
      amt: itemSale.amt,
      gst: itemSale.gst,
      label: sql<number | null>`coalesce(${itemSale.soldLabel}, ${itemStock.label})`.mapWith(Number),
      stockId: itemSale.item,
      weight: sql<number | null>`coalesce(${itemSale.soldWeight}, ${itemSale.tagWeight}, ${itemStock.netWeight}, ${itemSale.weight})`.mapWith(Number),
      pieces: itemSale.pieces,
      // The piece's weight in stock; it is weighed again as it comes back.
      tagWeight: itemStock.netWeight,
      melting: sql<number | null>`coalesce(${itemStock.melting}, ${itemSale.melting})`.mapWith(Number),
      typeName: itemType.name,
      metal: sql<string | null>`coalesce(${itemStock.metal}, ${itemType.metal})`,
    })
    .from(itemSale)
    .innerJoin(itemSaleBill, eq(itemSale.bill, itemSaleBill.id))
    .leftJoin(itemStock, eq(itemSale.item, itemStock.id))
    .leftJoin(itemType, sql`${itemType.id} = coalesce(${itemStock.itemType}, ${itemSale.itemType})`)
    .where(and(
      isNull(itemSaleBill.cancelledAt),
      sql`${itemSaleBill.date} >= ${start} and ${itemSaleBill.date} <= ${end}`,
      sql`(${itemSale.item} is not null or ${itemSale.itemType} is not null)`,
      notInArray(itemSale.id, returned),
      againstBill ? ne(itemSaleBill.id, againstBill) : undefined,
    ))
    .orderBy(asc(itemSaleBill.date), asc(itemSale.createdAt));
  return rows
    .filter((row) => row.customerId)
    .map((row) => ({
      lineId: row.lineId,
      billId: row.billId,
      billDay: istDate(parseDbDate(row.billDate!)),
      customerId: row.customerId!,
      name: row.stockId ? `${row.typeName ?? "Piece"} #${row.label ?? "-"}` : `${row.typeName ?? "Loose"}${row.pieces ? ` · ${row.pieces} pcs` : ""}`,
      metal: row.metal,
      weight: row.weight ?? 0,
      stockId: row.stockId,
      tagWeight: row.tagWeight,
      melting: row.melting ?? 0,
      paid: paidForLine(row, row),
      gst: row.gst ?? 0,
      amt: row.amt ?? 0,
      billDue: round2(Math.max(0, row.due)),
    }));
}
export type ReturnableLine = Awaited<ReturnType<typeof returnableLines>>[number];

// weight: what a labelled piece weighs as it comes back; left out, it keeps its weight in stock.
export type ReturnInput = { lineId: string; amt: number; weight?: number | null };

// Checks and locks the lines being brought back on a bill of `date` for `customerId`, and works
// out how much of the credit goes to each earlier bill's own balance. Call before the bill is
// written; `takeBack` then writes it.
export async function prepareReturns(tx: Tx, customerId: string, date: string, returns: ReturnInput[], billId?: string) {
  if (returns.length === 0) return null;
  const ids = returns.map((row) => row.lineId);
  const lines = await tx
    .select({ line: itemSale, bill: itemSaleBill })
    .from(itemSale)
    .innerJoin(itemSaleBill, eq(itemSale.bill, itemSaleBill.id))
    .where(inArray(itemSale.id, ids))
    .for("update");
  if (lines.length !== ids.length) throw new UserError("A returned piece is not on any bill. Reload and try again.");

  const already = await tx.select({ line: saleReturn.line }).from(saleReturn)
    .where(and(inArray(saleReturn.line, ids), billId ? ne(saleReturn.againstBill, billId) : undefined));
  const day = istDate(parseDbDate(date));
  const first = firstReturnDay(day);
  const prepared = returns.map((input) => {
    const { line, bill } = lines.find((row) => row.line.id === input.lineId)!;
    if (bill.customer !== customerId) throw new UserError("A returned piece was not bought by this customer.");
    if (bill.cancelledAt) throw new UserError("A returned piece is on a cancelled bill.");
    if (bill.id === billId) throw new UserError("A bill cannot take back its own piece.");
    if (!line.item && !line.itemType) throw new UserError("Misc items cannot be returned this way.");
    if (already.some((row) => row.line === line.id)) throw new UserError("A piece on this bill has already been returned. Reload and try again.");
    const billDay = istDate(parseDbDate(bill.date ?? bill.createdAt));
    if (billDay > day) throw new UserError(`A returned piece was bought on ${dateOnly(bill.date)}, after this bill's date.`);
    if (billDay < first) throw new UserError(`A returned piece was bought on ${dateOnly(bill.date)}: pieces can be returned within ${RETURN_DAYS} days only.`);
    const most = paidForLine(line, bill);
    const amt = round2(input.amt);
    if (!(amt > 0) || amt > most + 0.005) throw new UserError(`The credit for a returned piece must be above zero and at most ${inr(most)}, what was paid for it.`);
    return { line, bill, amt: Math.min(amt, most), gst: gstIn(Math.min(amt, most), line), weight: line.item ? input.weight ?? null : null };
  });

  // The credit first clears what is still owed on the piece's own bill.
  const lockedBills = await tx.select().from(itemSaleBill)
    .where(inArray(itemSaleBill.id, [...new Set(prepared.map((row) => row.bill.id))]))
    .for("update");
  const dueLeft = new Map(lockedBills.map((row) => [row.id, round2(Math.max(0, (row.totalAmt ?? 0) - (row.paidAmt ?? 0)))]));
  const toOwnBill = new Map<string, number>();
  for (const row of prepared) {
    const part = Math.min(row.amt, dueLeft.get(row.bill.id) ?? 0);
    if (part <= 0) continue;
    dueLeft.set(row.bill.id, round2((dueLeft.get(row.bill.id) ?? 0) - part));
    toOwnBill.set(row.bill.id, round2((toOwnBill.get(row.bill.id) ?? 0) + part));
  }
  const credit = round2(prepared.reduce((sum, row) => sum + row.amt, 0));
  const ownBills = round2([...toOwnBill.values()].reduce((sum, amt) => sum + amt, 0));
  return { prepared, toOwnBill, credit, ownBills, left: round2(credit - ownBills) };
}
export type PreparedReturns = NonNullable<Awaited<ReturnType<typeof prepareReturns>>>;

// Writes the returns against bill `billId`, now written: the pieces back into stock, the credit
// onto the earlier bills' balances, `onBill` of it onto this bill, and `excess` to the customer's
// other dues and then to सावकारी or paid back. `createdAt` as for the bill's own rows. `had`, for
// a bill being corrected, is what undoReturns gave: a return it already had keeps the label it got
// then, or its old one if it was made before returns were relabelled.
export async function takeBack(
  tx: Tx,
  userId: number,
  args: { ready: PreparedReturns; billId: string; customerId: string; date: string; onBill: number; excess: number; excessTo: ExcessTo; createdAt?: Date; had?: ReturnedLabels },
) {
  const { ready, billId, customerId, date, onBill, excessTo, createdAt } = args;
  const rows = await tx.insert(saleReturn).values(ready.prepared.map((row) => ({
    date, line: row.line.id, fromBill: row.bill.id, againstBill: billId, customer: customerId, amt: row.amt, gst: row.gst, createdAt,
  }))).returning();

  // The pieces back on the shelf, each under a new label; loose weight back into its lot.
  const stockIds = ready.prepared.map((row) => row.line.item).filter((id): id is string => !!id);
  if (stockIds.length > 0) {
    const back = await tx.update(itemStock).set({ status: "stock", updatedAt: new Date() })
      .where(and(inArray(itemStock.id, stockIds), eq(itemStock.status, "sold")))
      .returning({ id: itemStock.id });
    if (back.length !== stockIds.length) throw new UserError("A returned piece is no longer marked as sold. Reload and check it.");
    // Weighed again: the piece is in stock at its weight now (a lost kadi replaced, say).
    for (const row of ready.prepared) {
      if (row.line.item && row.weight != null) await setPieceWeight(tx, userId, { stockId: row.line.item, weight: row.weight, date, againstBill: billId });
    }
    for (const row of ready.prepared) {
      const had = args.had?.get(row.line.id);
      if (row.line.item && had !== null) await relabelPiece(tx, userId, { stockId: row.line.item, date, againstBill: billId, label: had });
    }
  }
  for (const row of ready.prepared.filter((r) => !r.line.item)) {
    const saved = rows.find((r) => r.line === row.line.id)!;
    await recordLoose(tx, {
      itemType: row.line.itemType!, melting: row.line.melting ?? 0, wastage: row.line.lotWastage ?? 0, making: row.line.lotMaking ?? 0,
      direction: "in", weight: row.line.weight ?? 0, pieces: row.line.pieces,
      sourceTable: "sale_return", sourceId: saved.id, desc: `Returned by the customer, from the bill of ${dateOnly(row.bill.date)}`, date,
    });
  }

  // The credit, in its order. None of it moves cash but a refund.
  for (const [fromBill, amt] of ready.toOwnBill) {
    await tx.update(itemSaleBill).set({ paidAmt: sql`coalesce(${itemSaleBill.paidAmt}, 0) + ${amt}`, updatedAt: new Date() }).where(eq(itemSaleBill.id, fromBill));
    await tx.insert(itemSaleDetails).values({ sale: fromBill, date, amtPaid: amt, mode: "return", returnBill: billId, createdAt });
  }
  if (onBill > 0) {
    await tx.insert(itemSaleDetails).values({ sale: billId, date, amtPaid: onBill, mode: "return", returnBill: billId, createdAt });
  }
  let excess = round2(args.excess);
  let toDues = 0;
  let toLend = 0;
  let refunded = 0;
  if (excess > 0) {
    const { paid, left } = await payDuesFromReturn(tx, userId, customerId, excess, date, billId);
    toDues = paid;
    excess = left;
  }
  if (excess > 0 && excessTo === "lend") {
    let { lendId } = await heldFor(tx, customerId);
    if (!lendId) {
      const [account] = await tx.insert(lend).values({ lender: customerId }).returning();
      await logAudit(tx, userId, { tableName: "lend", recordId: account.id, action: "insert", newValues: account });
      lendId = account.id;
    }
    await tx.insert(lendEntry).values({ lend: lendId, date, type: "taken", amt: excess, mode: "sale_return", sale: billId, note: "Credit for a returned piece", createdAt });
    toLend = excess;
  } else if (excess > 0 && excessTo !== "lend") {
    await recordCash(tx, {
      direction: "out", amt: excess, location: locationFor(excessTo), sourceTable: "sale_return_refund", sourceId: billId,
      desc: "Paid back for a returned piece", date, createdAt,
    });
    refunded = excess;
  }
  return { returns: rows, toOwnBills: Object.fromEntries(ready.toOwnBill), onBill, toDues, toLend, refunded, excessTo };
}

// Bill `saleId` cannot be cancelled or corrected while a line on it has been returned on another bill.
export async function assertNotReturnedFrom(tx: Tx, saleId: string) {
  const [row] = await tx.select({ date: saleReturn.date }).from(saleReturn).where(eq(saleReturn.fromBill, saleId)).limit(1);
  if (row) throw new UserError(`A piece on this bill was returned on ${dateOnly(row.date)} against a later bill. Edit that bill to take the return off first.`);
}

// For each line a bill had taken back: the new label its piece got, or null if it kept its own.
export type ReturnedLabels = Map<string, number | null>;

// Takes back out what bill `saleId` wrote for the pieces returned on it, as if they had not been:
// the pieces sold again, the credit off the earlier bills, dues, सावकारी and cash. For the owner's
// correction of the bill (unwriteSale). Fails if a piece has since moved or the credit kept for
// the customer has been spent.
export async function undoReturns(tx: Tx, saleId: string) {
  const rows = await tx.select().from(saleReturn).where(eq(saleReturn.againstBill, saleId));
  // Rows paid by the credit on this bill itself go with the bill's own rows.
  const paidElsewhere = await tx.delete(itemSaleDetails)
    .where(and(eq(itemSaleDetails.returnBill, saleId), ne(itemSaleDetails.sale, saleId)))
    .returning();
  for (const row of paidElsewhere) {
    await tx.update(itemSaleBill).set({ paidAmt: sql`coalesce(${itemSaleBill.paidAmt}, 0) - ${row.amtPaid ?? 0}`, updatedAt: new Date() })
      .where(eq(itemSaleBill.id, row.sale!));
  }
  const loans = await tx.delete(loanEntry).where(eq(loanEntry.returnBill, saleId)).returning();
  const repairs = await tx.delete(itemRepairingPayment).where(eq(itemRepairingPayment.returnBill, saleId)).returning();
  for (const row of repairs) {
    await tx.update(itemRepairing).set({ paidAmt: sql`coalesce(${itemRepairing.paidAmt}, 0) - ${row.amt ?? 0}`, updatedAt: new Date() })
      .where(eq(itemRepairing.id, row.repair));
  }
  const kept = await tx.select().from(lendEntry).where(and(eq(lendEntry.sale, saleId), eq(lendEntry.mode, "sale_return")));
  if (kept.length > 0) {
    const { held } = await heldFor(tx, (await tx.select({ lender: lend.lender }).from(lend).where(eq(lend.id, kept[0].lend)))[0].lender);
    const amt = round2(kept.reduce((sum, row) => sum + (row.amt ?? 0), 0));
    if (held + 0.005 < amt) throw new UserError(`The ${inr(amt)} kept for the customer from the returned piece has since been spent, so the return cannot be undone.`);
    await tx.delete(lendEntry).where(inArray(lendEntry.id, kept.map((row) => row.id)));
  }
  const refunds = await tx.delete(cashLedger).where(and(eq(cashLedger.sourceTable, "sale_return_refund"), eq(cashLedger.sourceId, saleId))).returning();
  const labels: ReturnedLabels = new Map();
  if (rows.length === 0) return { returns: [], labels, paidElsewhere, loans, repairs, kept, refunds };

  // The pieces leave the shelf again.
  const lines = await tx.select().from(itemSale).where(inArray(itemSale.id, rows.map((row) => row.line)));
  const stockIds = lines.map((line) => line.item).filter((id): id is string => !!id);
  if (stockIds.length > 0) {
    const out = await tx.update(itemStock).set({ status: "sold", updatedAt: new Date() })
      .where(and(inArray(itemStock.id, stockIds), eq(itemStock.status, "stock")))
      .returning({ id: itemStock.id });
    if (out.length !== stockIds.length) throw new UserError("A piece returned on this bill has since been sold or moved, so the return cannot be undone.");
  }
  await undoReturnWeights(tx, saleId);
  const relabelled = await undoReturnLabels(tx, saleId);
  for (const line of lines) labels.set(line.id, relabelled.find((change) => change.item === line.item)?.newLabel ?? null);
  const looseIds = rows.filter((row) => lines.find((line) => line.id === row.line && !line.item)).map((row) => row.id);
  if (looseIds.length > 0) {
    const moved = await tx.delete(looseStockLedger)
      .where(and(eq(looseStockLedger.sourceTable, "sale_return"), inArray(looseStockLedger.sourceId, looseIds)))
      .returning();
    const lots = await looseBalances(tx, [...new Set(moved.map((row) => row.itemType))]);
    for (const row of moved) {
      const lot = lots.find((l) => lotKey(l) === lotKey({ itemTypeId: row.itemType, melting: row.melting ?? 0, wastage: row.wastage, making: row.making }));
      if ((lot?.weight ?? 0) < -0.0005 || (lot?.pieces ?? 0) < 0) {
        throw new UserError("Loose metal returned on this bill has since been sold, so the return cannot be undone.");
      }
    }
  }
  await tx.delete(saleReturn).where(eq(saleReturn.againstBill, saleId));
  return { returns: rows, labels, paidElsewhere, loans, repairs, kept, refunds };
}
