import "server-only";
import { and, count, eq } from "drizzle-orm";
import { db } from "@/db";
import { entity } from "@/db/schema/entities";
import { bc, bcPayment } from "@/db/schema/finance";
import {
  goldLoan, goldLoanPayment, itemOrder, itemOrderPayment, itemRepairing, itemRepairingPayment,
  itemSaleBill, itemSaleDetails, oldItem, oldItemPayment,
} from "@/db/schema/sales";
import { grams } from "@/lib/format";

// Correcting the customer on a record entered under the wrong person. Only the record's customer
// changes, with whatever belongs to the record alone; amounts, dates and the cash book stay as
// they are (cash lines carry no customer of their own). A record tied to something else of the
// old customer's (their deposit, a sale bill, a defaulted girvi) is refused: moving one half of
// such a pair would leave the other half with the wrong person.

export type CorrectKind = "bc" | "gold_loan" | "repair" | "order" | "old_item";
export const CORRECT_KINDS: CorrectKind[] = ["bc", "gold_loan", "repair", "order", "old_item"];

export const KIND_LABEL: Record<CorrectKind, string> = {
  bc: "BC", gold_loan: "girvi", repair: "repair", order: "order", old_item: "old metal purchase",
};

export type CorrectionPlan = {
  customer: string | null;
  customerName: string | null;
  blocked: string | null; // why it cannot be moved, or null
  moves: string; // what moves to the new customer, in words
  oldItems: string[]; // old metal that moves with an order
};

type Reader = Pick<typeof db, "select">;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

async function nameOf(reader: Reader, id: string | null) {
  if (!id) return null;
  const [row] = await reader.select({ name: entity.name }).from(entity).where(eq(entity.id, id));
  return row?.name ?? null;
}

// `lock` takes a row lock on the record, for use inside the correcting transaction.
export async function correctionPlan(reader: Reader, kind: CorrectKind, id: string, lock = false): Promise<CorrectionPlan | null> {
  const plan = (customer: string | null, blocked: string | null, moves: string, oldItems: string[] = []) =>
    nameOf(reader, customer).then((customerName) => ({ customer, customerName, blocked, moves, oldItems }));

  if (kind === "bc") {
    const q = reader.select({ customer: bc.customer }).from(bc).where(eq(bc.id, id));
    const [row] = lock ? await q.for("update") : await q;
    if (!row) return null;
    const [[payments], [fromDeposit], [used]] = await Promise.all([
      reader.select({ n: count() }).from(bcPayment).where(eq(bcPayment.bc, id)),
      reader.select({ n: count() }).from(bcPayment).where(and(eq(bcPayment.bc, id), eq(bcPayment.mode, "lend"))),
      reader.select({ n: count() }).from(itemSaleDetails).where(and(eq(itemSaleDetails.bc, id), eq(itemSaleDetails.mode, "bc"))),
    ]);
    const blocked = used.n > 0
      ? "This BC has been used on a sale bill, and the bill would have to move with it. That is not possible yet."
      : fromDeposit.n > 0
        ? `${plural(fromDeposit.n, "instalment was", "instalments were")} paid from this customer's deposit (सावकारी), which is their money. Remove ${fromDeposit.n === 1 ? "that instalment" : "those instalments"} first, correct the customer, then take ${fromDeposit.n === 1 ? "it" : "them"} again.`
        : null;
    return plan(row.customer, blocked, `This BC and its ${plural(payments.n, "instalment")}`);
  }

  if (kind === "gold_loan") {
    const q = reader.select({ customer: goldLoan.customer, status: goldLoan.status }).from(goldLoan).where(eq(goldLoan.id, id));
    const [row] = lock ? await q.for("update") : await q;
    if (!row) return null;
    const [[payments], [metal]] = await Promise.all([
      reader.select({ n: count() }).from(goldLoanPayment).where(eq(goldLoanPayment.loan, id)),
      reader.select({ n: count() }).from(oldItem).where(eq(oldItem.goldLoan, id)),
    ]);
    const blocked = row.status === "defaulted" || metal.n > 0
      ? "This girvi was defaulted and its pledge turned into old metal, so it cannot be moved."
      : null;
    return plan(row.customer, blocked, `This girvi and its ${plural(payments.n, "payment")}`);
  }

  if (kind === "repair") {
    const q = reader.select({ customer: itemRepairing.customer }).from(itemRepairing).where(eq(itemRepairing.id, id));
    const [row] = lock ? await q.for("update") : await q;
    if (!row) return null;
    const [[payments], [fromReturn]] = await Promise.all([
      reader.select({ n: count() }).from(itemRepairingPayment).where(eq(itemRepairingPayment.repair, id)),
      reader.select({ n: count() }).from(itemRepairingPayment).where(and(eq(itemRepairingPayment.repair, id), eq(itemRepairingPayment.mode, "return"))),
    ]);
    const blocked = fromReturn.n > 0
      ? "Part of the charge was paid from a sale return credit on this customer's bill, so it cannot be moved."
      : null;
    return plan(row.customer, blocked, `This repair and its ${plural(payments.n, "payment")}`);
  }

  if (kind === "order") {
    const q = reader.select({ customer: itemOrder.customer }).from(itemOrder).where(eq(itemOrder.id, id));
    const [row] = lock ? await q.for("update") : await q;
    if (!row) return null;
    const [[payments], [bills], metal] = await Promise.all([
      reader.select({ n: count() }).from(itemOrderPayment).where(eq(itemOrderPayment.order, id)),
      reader.select({ n: count() }).from(itemSaleBill).where(eq(itemSaleBill.order, id)),
      reader.select({ id: oldItem.id, weight: oldItem.weight, saleBill: oldItem.saleBill }).from(oldItem).where(eq(oldItem.order, id)),
    ]);
    const blocked = bills.n > 0
      ? "This order was delivered on a sale bill, and the bill would have to move with it. That is not possible yet."
      : metal.some((m) => m.saleBill)
        ? "Old metal given on this order is also on a sale bill, so it cannot be moved."
        : null;
    const weight = metal.reduce((total, m) => total + (m.weight ?? 0), 0);
    const moves = `This order and its ${plural(payments.n, "advance")}`
      + (metal.length > 0 ? `, with the old metal given as advance (${grams(weight)})` : "");
    return plan(row.customer, blocked, moves, metal.map((m) => m.id));
  }

  const q = reader.select({ customer: oldItem.customer, saleBill: oldItem.saleBill, order: oldItem.order, goldLoan: oldItem.goldLoan })
    .from(oldItem).where(eq(oldItem.id, id));
  const [row] = lock ? await q.for("update") : await q;
  if (!row) return null;
  const [payments] = await reader.select({ n: count() }).from(oldItemPayment).where(eq(oldItemPayment.oldItem, id));
  const blocked = row.saleBill
    ? "This old metal was taken on a sale bill, and the bill would have to move with it. That is not possible yet."
    : row.order
      ? "This old metal was given as advance on an order. Correct the customer on the order instead: the old metal moves with it."
      : row.goldLoan
        ? "This old metal came from a defaulted girvi, so it cannot be moved."
        : null;
  return plan(row.customer, blocked, `This old metal purchase and its ${plural(payments.n, "payment")}`);
}

// The record's table, for the update and the audit log.
export const TABLE = { bc, gold_loan: goldLoan, repair: itemRepairing, order: itemOrder, old_item: oldItem } as const;
export const TABLE_NAME: Record<CorrectKind, string> = {
  bc: "bc", gold_loan: "gold_loan", repair: "item_repairing", order: "item_order", old_item: "old_item",
};
export const PAGE: Record<CorrectKind, string> = {
  bc: "/bc", gold_loan: "/gold-loans", repair: "/repairs", order: "/orders", old_item: "/old-gold",
};
