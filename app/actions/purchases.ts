"use server";

import { db } from "@/db";
import { bill, itemOrder, itemPurchased, itemStock, itemType, billPayment, langdiLedger, looseStockLedger, supplierFineEntry, supplierReturn, supplierReturnUse } from "@/db/schema/sales";
import { loanEntry } from "@/db/schema/finance";
import { entity } from "@/db/schema/entities";
import { and, eq, inArray, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { convertStandard, Standard } from "@/lib/standards";
import { Tx } from "@/lib/entities";
import { isBullionStandard, isStandard, langdiToFine, purityCutOf, recordMetal } from "@/lib/metal";
import { getCurrentUser, logAudit, requireOwner } from "@/lib/dal";
import { parseDue } from "@/lib/due";
import { dateOnly, grams, inr, istDate, istTime, parseDbDate } from "@/lib/format";
import { entryDate, fail, FormState, isUuid, num, text, UserError } from "@/lib/form";
import { eraseCash, isCashMode, locationFor, recordCash, rewriteCash } from "@/lib/ledger";
import { GST_PCT, round2, round3 } from "@/lib/pricing";
import { amountLeeway, billFigures, FINE_LEEWAY, lineFigures, MILLIGRAM, PAISA, type BillPosition, type ReturnCredit } from "@/lib/purchase-calc";
import { supplierReturns } from "@/lib/supplier-return";
import { billFineStandard, billStandard, fineHeld, loanAccountFor, loanBalance, lockBill, refreshBill, tiedToSupplier } from "@/lib/purchase-bill";

export async function createSupplier(name: string, contact?: string) {
  const user = await getCurrentUser();
  try {
    const [newSupplier] = await db.insert(entity).values({
      name,
      type: "supplier",
      contact,
    }).returning();
    await logAudit(db, user.id, { tableName: "entity", recordId: newSupplier.id, action: "insert", newValues: newSupplier });

    revalidatePath("/purchases/new");
    return { success: true, data: newSupplier };
  } catch (error) {
    console.error("Supplier creation failed:", error);
    return { success: false, error: "Failed to create supplier." };
  }
}

// A loose type (mani) is kept by weight; piecesPerGram is how many of it weigh a gram, if that is known.
export async function createItemType(name: string, metal: string, loose = false, piecesPerGram?: number, counted = false) {
  const user = await getCurrentUser();
  try {
    const [newItemType] = await db.insert(itemType).values({
      name,
      metal,
      loose,
      piecesPerGram: loose && piecesPerGram && piecesPerGram > 0 ? Math.trunc(piecesPerGram) : null,
      counted: loose && counted,
    }).returning();
    await logAudit(db, user.id, { tableName: "item_type", recordId: newItemType.id, action: "insert", newValues: newItemType });

    revalidatePath("/inventory");
    revalidatePath("/purchases/new");
    return { success: true, data: newItemType };
  } catch (error) {
    console.error("Item Type creation failed:", error);
    return { success: false, error: "Failed to create item type." };
  }
}

// A bill as the form sends it. The fine, labour and amounts are worked out here again from the
// items (lib/purchase-calc), never taken from the form.
export type PurchasePayload = {
  date?: string; // the bill's own day (YYYY-MM-DD) when it is entered later; today if left out
  time?: string; // the time on that day (HH:MM); the time now if left out
  supplierId: string;
  metal: string;
  standard: Standard;
  rate: number | null; // null while the rate is not fixed yet
  // Rupees on the whole bill: minus for a round-off or discount the supplier allows, plus for a charge.
  adjustment?: number;
  // Grams on the fine worked out from the items, so that the bill matches the supplier's paper bill.
  fineAdjustment?: number;
  billLabour?: number; // rupees of labour on the whole bill, after GST
  gst?: boolean; // the supplier charges GST (GST_PCT)
  // Pieces sent back earlier that are taken off this bill, and for each whether the supplier
  // gives its making and extra charges back too.
  returns?: { id: string; labourBack: boolean }[];
  paidAmt: number; // paid along with the bill, in rupees
  mode: string;
  // The supplier's credit on what is left unpaid: a number of days from the bill's day, or the
  // due date itself. Both empty when no date was agreed. Not used by an edit.
  creditDays?: string;
  dueDate?: string;
  items: Array<{
    id?: string; // an item already on the bill, when it is edited
    itemTypeId: string;
    grossWeight: number;
    netWeight: number;
    melting: number;
    wastage: number;
    making: number;
    extraCharges: number;
    orderId?: string;
  }>;
};

function revalidatePurchases(billId?: string) {
  revalidatePath("/purchases");
  if (billId) revalidatePath(`/purchases/${billId}`);
  revalidatePath("/inventory");
  revalidatePath("/orders");
  revalidatePath("/dashboard");
  revalidatePath("/ledgers");
  revalidatePath("/daybook");
  revalidatePath("/loans");
  revalidatePath("/loans/[kind]/[id]", "page");
  revalidatePath("/parties");
  revalidatePath("/metal");
  revalidatePath("/parties/[id]", "page");
  revalidatePath("/inventory/[id]", "page");
}

// The returned pieces chosen on the form, locked, with what of each is still to come. The labour
// choice made on the bill is kept on the return. `billId` is the bill being corrected: what it had
// taken off is given back first.
async function returnCredits(tx: Tx, payload: PurchasePayload, billId?: string): Promise<ReturnCredit[]> {
  if (billId) await tx.delete(supplierReturnUse).where(eq(supplierReturnUse.bill, billId));
  const chosen = new Map((payload.returns ?? []).map((ret) => [ret.id, Boolean(ret.labourBack)]));
  if (chosen.size === 0) return [];
  if (![...chosen.keys()].every(isUuid) || !isUuid(payload.supplierId)) throw new UserError("A returned piece on the form was not found. Reload the page.");
  // Locked so that two bills cannot take off the same return.
  await tx.select({ id: supplierReturn.id }).from(supplierReturn).where(inArray(supplierReturn.id, [...chosen.keys()])).for("update");
  const found = (await supplierReturns(tx, { supplier: payload.supplierId }))
    .filter((ret) => chosen.has(ret.id) && ret.metal === payload.metal);
  if (found.length !== chosen.size) throw new UserError("A returned piece on the form is not this supplier's or this metal's. Reload the page.");

  const credits: ReturnCredit[] = [];
  for (const ret of found) {
    const labourBack = chosen.get(ret.id)!;
    if (labourBack !== ret.labourBack) await tx.update(supplierReturn).set({ labourBack, updatedAt: new Date() }).where(eq(supplierReturn.id, ret.id));
    credits.push({ id: ret.id, fine: ret.fineLeft, labour: labourBack ? Math.max(0, round2(ret.billedLabour - ret.labourUsed)) : 0 });
  }
  return credits;
}

async function saveReturnUses(tx: Tx, billId: string, uses: ReturnCredit[]) {
  if (uses.length === 0) return;
  await tx.insert(supplierReturnUse).values(uses.map((use) => ({ supplierReturn: use.id, bill: billId, fine: use.fine, labour: use.labour })));
}

// The bill's figures from a payload, after checking what the form cannot be trusted with. An edit
// checks the payment with the bill itself: money already paid may be more than the corrected bill.
function parsePurchase(payload: PurchasePayload, returns: ReturnCredit[], editing = false) {
  if (!isUuid(payload.supplierId)) throw new UserError("Choose a supplier.");
  if (payload.metal !== "Gold" && payload.metal !== "Silver") throw new UserError("Choose gold or silver.");
  if (!isStandard(payload.standard)) throw new UserError("Choose the bill's standard.");
  const rate = payload.rate && payload.rate > 0 ? round2(payload.rate) : null;
  if (payload.rate !== null && payload.rate !== undefined && payload.rate < 0) throw new UserError("The rate cannot be below zero.");
  const paidAmt = round2(payload.paidAmt || 0);
  if (paidAmt < 0) throw new UserError("The amount paid cannot be below zero.");
  if (paidAmt > 0 && !isCashMode(payload.mode)) throw new UserError("Choose how the supplier was paid.");
  if (payload.items.length === 0) throw new UserError("Add at least one item.");
  const items = payload.items.map((item) => ({
    ...item,
    grossWeight: round3(item.grossWeight || 0),
    netWeight: round3(item.netWeight || item.grossWeight || 0),
    melting: round3(item.melting || 0),
    wastage: round3(item.wastage || 0),
    making: round2(item.making || 0),
    extraCharges: round2(item.extraCharges || 0),
  }));
  for (const item of items) {
    if (item.grossWeight <= 0 || item.netWeight > item.grossWeight) throw new UserError("Enter each item's gross weight; net weight cannot be more than gross.");
    if (item.melting <= 0 || item.melting > 100) throw new UserError("Melting must be between 0 and 100.");
    if (item.wastage < 0 || item.making < 0 || item.extraCharges < 0) throw new UserError("Wastage, making and extra charges cannot be below zero.");
  }
  const adjustment = round2(payload.adjustment || 0);
  const fineAdjustment = round3(payload.fineAdjustment || 0);
  const billLabour = round2(payload.billLabour || 0);
  if (billLabour < 0) throw new UserError("The bill's labour cannot be below zero.");
  if (Math.abs(fineAdjustment) > FINE_LEEWAY + MILLIGRAM) throw new UserError(`The fine on the paper bill can differ from the items' fine by at most ${FINE_LEEWAY.toFixed(3)} g.`);
  const gstPct = payload.gst ? GST_PCT : null;
  const unadjusted = billFigures(items, { standard: payload.standard, rate, fineAdjustment, billLabour, gstPct, returns });
  const leeway = amountLeeway(rate ? unadjusted.billAmt : unadjusted.charges);
  if (Math.abs(adjustment) > leeway + PAISA) throw new UserError(`The amount on the paper bill can differ from the worked-out amount by at most ${inr(leeway)} (10%).`);
  const figures = billFigures(items, { standard: payload.standard, rate, adjustment, fineAdjustment, billLabour, gstPct, returns });
  if (figures.fine < -MILLIGRAM) throw new UserError("The fine adjustment takes off more fine than the items come to.");
  // A discount can come off the rupees of the bill, never more. Without a rate those are only the
  // making and extra charges: the fine is owed in grams.
  if (!rate && figures.charges < -PAISA) throw new UserError(`With no rate fixed, the adjustment can take off at most the rupees of the bill (${inr(figures.charges - adjustment)}).`);
  if (rate && figures.billAmt < -PAISA) throw new UserError("The adjustment takes off more than the bill comes to.");
  if (!editing) checkPaidWithBill(paidAmt, rate, figures);
  return { ...payload, rate, adjustment, fineAdjustment, billLabour, gstPct, paidAmt, items, figures };
}

// Without a rate, only the charges can be paid in rupees; with one, no more than the bill.
function checkPaidWithBill(paidAmt: number, rate: number | null, figures: ReturnType<typeof billFigures>) {
  const cap = rate ? figures.billAmt : figures.charges;
  if (paidAmt > cap + PAISA) {
    throw new UserError(rate
      ? `That is more than the bill comes to (${inr(cap)}).`
      : `With no rate fixed, only the making, labour and charges (${inr(cap)}) can be paid with the bill. Enter the rate to pay for the fine too.`);
  }
}

async function checkTypes(tx: Tx, metal: string, items: { itemTypeId: string }[]) {
  const types = await tx.select({ id: itemType.id, metal: itemType.metal }).from(itemType);
  for (const item of items) {
    if (!types.some((type) => type.id === item.itemTypeId && type.metal === metal)) {
      throw new UserError(`Choose a ${metal.toLowerCase()} item type for every item.`);
    }
  }
}

// The ordered piece has arrived from the maker; or, taken off the bill, it has not after all.
async function orderArrived(tx: Tx, orderId: string | null | undefined) {
  if (!orderId) return;
  await tx.update(itemOrder)
    .set({ status: "at shop", updatedAt: new Date() })
    .where(and(eq(itemOrder.id, orderId), inArray(itemOrder.status, ["order taken", "being made"])));
}
async function orderNotArrived(tx: Tx, orderId: string | null | undefined) {
  if (!orderId) return;
  const [still] = await tx.select({ id: itemPurchased.id }).from(itemPurchased).where(eq(itemPurchased.order, orderId));
  if (still) return;
  await tx.update(itemOrder)
    .set({ status: "being made", updatedAt: new Date() })
    .where(and(eq(itemOrder.id, orderId), eq(itemOrder.status, "at shop")));
}

const itemValues = (item: ReturnType<typeof parsePurchase>["items"][number], standard: Standard, rate: number | null) => ({
  itemType: item.itemTypeId,
  grossWeight: item.grossWeight,
  netWeight: item.netWeight,
  melting: item.melting,
  wastage: item.wastage,
  making: item.making,
  extraCharges: item.extraCharges,
  amt: lineFigures(item, standard, rate).amt,
  order: item.orderId && isUuid(item.orderId) ? item.orderId : null,
});

export async function createPurchase(payload: PurchasePayload) {
  const user = await getCurrentUser();
  try {
    // The bill, the pieces received and any payment made with it all carry the bill's own date.
    const date = entryDate(payload.date, payload.time);
    await db.transaction(async (tx) => {
      const p = parsePurchase(payload, await returnCredits(tx, payload));
      await checkTypes(tx, p.metal, p.items);
      const owes = p.figures.billAmt > p.paidAmt + PAISA || (!p.rate && p.figures.fine > MILLIGRAM);
      const dueDate = owes ? parseDue(p.dueDate, p.creditDays, date) : null;
      const [newBill] = await tx.insert(bill).values({
        supplier: p.supplierId,
        date,
        metal: p.metal,
        standard: p.standard,
        rate: p.rate,
        fine: p.figures.fine,
        labour: p.figures.labour,
        adjustment: p.adjustment || null,
        finePure: true,
        fineAdjustment: p.fineAdjustment || null,
        billLabour: p.billLabour || null,
        gstPct: p.gstPct,
        returnFine: p.figures.returnFine || null,
        returnLabour: p.figures.returnLabour || null,
        finePaid: 0,
        billAmt: p.figures.billAmt,
        paidAmt: 0,
        dueDate,
      }).returning();
      await saveReturnUses(tx, newBill.id, p.figures.uses);

      if (p.paidAmt > 0) {
        // Written in the same moment as the bill, which is how it is known later as paid with it.
        const [payment] = await tx.insert(billPayment).values({
          bill: newBill.id, date, amt: p.paidAmt, mode: p.mode, createdAt: newBill.createdAt,
        }).returning();
        await recordCash(tx, {
          direction: "out", amt: p.paidAmt, location: locationFor(p.mode as "cash" | "online"),
          sourceTable: "bill_payment", sourceId: payment.id, desc: "Payment to supplier on purchase bill", date,
        });
      }

      // The purchased items. They enter stock later, when each one is labelled. A millisecond apart,
      // so that the bill lists them in the order they were entered.
      for (const [index, item] of p.items.entries()) {
        const [newItem] = await tx.insert(itemPurchased).values({
          bill: newBill.id, ...itemValues(item, p.standard, p.rate), createdAt: new Date(newBill.createdAt.getTime() + index),
        }).returning();
        await orderArrived(tx, newItem.order);
      }
      const { row } = await refreshBill(tx, newBill.id);
      await logAudit(tx, user.id, { tableName: "bill", recordId: newBill.id, action: "insert", newValues: { ...row, items: p.items, returns: p.figures.uses, paidAmt: p.paidAmt, mode: p.mode } });
    });

    revalidatePurchases();
    return { success: true };
  } catch (error) {
    return { success: false, error: fail(error, "Failed to create purchase record.")?.error };
  }
}

// The bill's items that are already in the shop: labelled pieces, or weight added to loose stock.
async function labelledItems(tx: Tx, ids: string[]) {
  if (ids.length === 0) return new Set<string>();
  const pieces = await tx.select({ id: itemStock.item }).from(itemStock).where(inArray(itemStock.item, ids));
  const loose = await tx.select({ id: looseStockLedger.sourceId }).from(looseStockLedger)
    .where(and(eq(looseStockLedger.sourceTable, "item_purchased"), inArray(looseStockLedger.sourceId, ids)));
  return new Set([...pieces, ...loose].map((row) => row.id).filter((id): id is string => Boolean(id)));
}

// The cash or online payment written along with the bill, if there is one.
async function paymentWithBill(tx: Tx, row: typeof bill.$inferSelect) {
  const [payment] = await tx.select().from(billPayment).where(and(
    eq(billPayment.bill, row.id),
    inArray(billPayment.mode, ["cash", "online"]),
    sql`date_trunc('milliseconds', ${billPayment.createdAt}) = (select date_trunc('milliseconds', b.created_at) from bill b where b.id = ${row.id})`,
  ));
  return payment ?? null;
}

// After a bill has been corrected to less than was already given: fine beyond it is held by the
// supplier for the shop, and rupees beyond it go to the supplier's loan account. Nothing moves in
// the cash book or the metal stock; the bill shows both as lines of its own.
async function moveExcess(tx: Tx, userId: number,billId: string, position: BillPosition, row: typeof bill.$inferSelect) {
  // Held in the bill's own bar standard, as the supplier would hand it back.
  const standard = billStandard(row);
  const date = new Date().toISOString();
  const moved: string[] = [];
  if (position.finePaid - position.fine > MILLIGRAM) {
    const excess = round3(position.finePaid - position.fine);
    const held = round3(convertStandard(excess, billFineStandard(row), standard));
    const [payment] = await tx.insert(billPayment).values({
      bill: billId, date, mode: "fine_to_balance", fineWeight: held, standard, fineCredit: -excess,
    }).returning();
    await tx.insert(supplierFineEntry).values({
      date, supplier: row.supplier!, metal: row.metal ?? "Gold", standard, type: "owed", weight: held, mode: "edit",
      billPayment: payment.id, note: `Corrected purchase bill of ${dateOnly(row.date)}`,
    });
    moved.push(`${grams(held)} of ${standard} fine is now held by the supplier for the shop`);
    ({ position } = await refreshBill(tx, billId));
  }
  if (position.rupeesDue < -PAISA) {
    const excess = round2(-position.rupeesDue);
    const [payment] = await tx.insert(billPayment).values({ bill: billId, date, mode: "to_loan", amt: -excess }).returning();
    const account = await loanAccountFor(tx, row.supplier!);
    await tx.insert(loanEntry).values({
      loan: account, date, type: "given", amt: excess, mode: "purchase_excess", billPayment: payment.id,
      note: `Paid beyond corrected purchase bill of ${dateOnly(row.date)}`,
    });
    moved.push(`${inr(excess)} has gone to the supplier's loan account`);
    await refreshBill(tx, billId);
  }
  if (moved.length > 0) await logAudit(tx, userId, { tableName: "bill", recordId: billId, action: "update", newValues: { excessMoved: moved } });
  return moved;
}

// Correct a bill in place, as if it had been entered right the first time. While none of its
// items is in the shop, anything on it may change. Once one is, that item stays on the bill with
// its type and weights; its melting, wastage, making and extra charges may still change, and the
// supplier and metal stay as they are. The payment made with the bill may change too (and with
// it that day's cash book); payments made later stay as they were. Owner only.
export async function editPurchase(billId: string, payload: PurchasePayload, reason: string) {
  const owner = await requireOwner();
  let moved: string[] = [];
  try {
    if (!isUuid(billId)) throw new UserError("Bill not found.");
    if (!reason.trim()) throw new UserError("Write what was wrong with the bill.");

    await db.transaction(async (tx) => {
      const { row: was, position: wasAt } = await lockBill(tx, billId);
      const oldUses = await tx.select().from(supplierReturnUse).where(eq(supplierReturnUse.bill, billId));
      const p = parsePurchase(payload, await returnCredits(tx, payload, billId), true);
      const oldItems = await tx.select().from(itemPurchased).where(eq(itemPurchased.bill, billId)).for("update");
      const inShop = await labelledItems(tx, oldItems.map((item) => item.id));
      const names = new Map((await tx.select({ id: itemType.id, name: itemType.name }).from(itemType)).map((type) => [type.id, type.name]));

      if (inShop.size > 0 && p.supplierId !== was.supplier) throw new UserError("Some items of this bill are already in stock, so its supplier cannot change.");
      if (inShop.size > 0 && p.metal !== was.metal) throw new UserError("Some items of this bill are already in stock, so its metal cannot change.");
      if (p.supplierId !== was.supplier && await tiedToSupplier(tx, billId)) {
        throw new UserError("This bill has money or fine set against the supplier's own accounts, so its supplier cannot change.");
      }
      await checkTypes(tx, p.metal, p.items);

      const sent = new Map(p.items.filter((item) => item.id).map((item) => [item.id!, item]));
      for (const id of sent.keys()) {
        if (!oldItems.some((item) => item.id === id)) throw new UserError("An item of the form is not on this bill. Reload the page.");
      }
      for (const item of oldItems) {
        if (!inShop.has(item.id)) continue;
        const next = sent.get(item.id);
        const name = names.get(item.itemType ?? "") ?? "An item";
        if (!next) throw new UserError(`${name} of ${grams(item.netWeight)} is already in stock, so it cannot be taken off the bill.`);
        if (next.itemTypeId !== item.itemType) throw new UserError(`${name} is already in stock, so its item type cannot change.`);
        if (Math.abs(next.grossWeight - (item.grossWeight ?? 0)) > MILLIGRAM || Math.abs(next.netWeight - (item.netWeight || item.grossWeight || 0)) > MILLIGRAM) {
          throw new UserError(`${name} is already in stock, so its weight cannot change.`);
        }
      }

      // The day and time as they were shown: left alone, the bill keeps its exact moment.
      const wasAtDate = parseDbDate(was.date ?? was.createdAt);
      const unchanged = p.date === istDate(wasAtDate) && (!p.time || p.time === istTime(wasAtDate).slice(0, 5));
      const date = unchanged ? (was.date ?? was.createdAt.toISOString()) : entryDate(p.date, p.time);

      // Rupees beyond the labour were paid for fine at the old rate; the bill cannot lose its rate after that.
      if (wasAt.rate && !p.rate && wasAt.cash - (wasAt.labour) > PAISA) {
        throw new UserError(`Rupees beyond the making and extra charges have been paid at ${inr(wasAt.rate)} a gram, so the bill needs a rate.`);
      }

      // An older bill counted its fine in grams of its standard. Corrected, it is counted in pure
      // grams like every new bill, and the fine already given on it is counted again the same way.
      if (!was.finePure) {
        const factor = convertStandard(1, billStandard(was), "100");
        await tx.update(billPayment)
          .set({ fineCredit: sql`round((${billPayment.fineCredit} * ${factor})::numeric, 3)` })
          .where(and(eq(billPayment.bill, billId), sql`${billPayment.fineCredit} is not null`));
      }

      await tx.update(bill).set({
        supplier: p.supplierId, date, metal: p.metal, standard: p.standard, rate: p.rate,
        fine: p.figures.fine, labour: p.figures.labour, adjustment: p.adjustment || null,
        finePure: true, fineAdjustment: p.fineAdjustment || null, billLabour: p.billLabour || null, gstPct: p.gstPct,
        returnFine: p.figures.returnFine || null, returnLabour: p.figures.returnLabour || null, updatedAt: new Date(),
      }).where(eq(bill.id, billId));
      await saveReturnUses(tx, billId, p.figures.uses);

      for (const item of oldItems) {
        const next = sent.get(item.id);
        if (!next) {
          await tx.delete(itemPurchased).where(eq(itemPurchased.id, item.id));
          await orderNotArrived(tx, item.order);
          continue;
        }
        const values = itemValues(next, p.standard, p.rate);
        // An item already in stock keeps its order link.
        if (inShop.has(item.id)) values.order = item.order;
        await tx.update(itemPurchased).set({ ...values, updatedAt: new Date() }).where(eq(itemPurchased.id, item.id));
        if (values.order !== item.order) {
          await orderNotArrived(tx, item.order);
          await orderArrived(tx, values.order);
        }
      }
      // Items added now go after those already on the bill, in the order entered.
      for (const [index, item] of p.items.filter((item) => !item.id).entries()) {
        const [added] = await tx.insert(itemPurchased).values({
          bill: billId, ...itemValues(item, p.standard, p.rate), createdAt: new Date(Date.now() + index),
        }).returning();
        await orderArrived(tx, added.order);
      }

      // The payment made with the bill: its amount, mode and day follow the bill, and so does its cash book line.
      // Left as it was, it may be more than the corrected bill (the rest goes to the supplier's
      // loan account below); raised, it may not.
      const first = await paymentWithBill(tx, was);
      if (p.paidAmt > (first?.amt ?? 0) + PAISA) checkPaidWithBill(p.paidAmt, p.rate, p.figures);
      if (first && p.paidAmt <= 0) {
        await tx.delete(billPayment).where(eq(billPayment.id, first.id));
        await eraseCash(tx, "bill_payment", first.id);
      } else if (first) {
        const mode = p.mode as "cash" | "online";
        await tx.update(billPayment).set({ amt: p.paidAmt, mode, date, updatedAt: new Date() }).where(eq(billPayment.id, first.id));
        await rewriteCash(tx, "bill_payment", first.id, { amt: p.paidAmt, location: locationFor(mode), date });
      } else if (p.paidAmt > 0) {
        const mode = p.mode as "cash" | "online";
        const [payment] = await tx.insert(billPayment).values({ bill: billId, date, amt: p.paidAmt, mode, createdAt: was.createdAt }).returning();
        await recordCash(tx, {
          direction: "out", amt: p.paidAmt, location: locationFor(mode),
          sourceTable: "bill_payment", sourceId: payment.id, desc: "Payment to supplier on purchase bill", date,
        });
      }

      const { row, position } = await refreshBill(tx, billId);
      moved = await moveExcess(tx, owner.id, billId, position, row);

      await logAudit(tx, owner.id, {
        tableName: "bill",
        recordId: billId,
        action: "update",
        oldValues: { ...was, items: oldItems, returns: oldUses, paidWithBill: first },
        newValues: { ...row, items: p.items, returns: p.figures.uses, paidWithBill: { amt: p.paidAmt, mode: p.mode }, edited: reason.trim() },
      });
    });

    revalidatePurchases(billId);
    return { success: true as const, id: billId, moved };
  } catch (error) {
    return { success: false as const, error: fail(error, "Could not save the corrected bill.")?.error };
  }
}

// --- Payments made later, from the bill's page (or the day book). ---

// A payment in rupees. Rupees go to the making and extra charges first. Beyond them they pay for
// fine, which needs the rate: if the bill has none yet, the rate entered with the payment fixes it.
async function readyForRupees(tx: Tx, billId: string, amt: number, formData: FormData) {
  let { row, position } = await lockBill(tx, billId);
  if (position.ratePending && amt > position.labourLeft + PAISA) {
    const rate = round2(num(formData, "rate"));
    if (rate <= 0) {
      throw new UserError(position.labourLeft > PAISA
        ? `Only ${inr(position.labourLeft)} of making, labour and GST can be paid before the rate is fixed. Enter the rate to pay for the fine.`
        : "Only the fine is left to pay. Enter the rate to pay for it in rupees, or pay it in fine.");
    }
    await tx.update(bill).set({ rate, updatedAt: new Date() }).where(eq(bill.id, billId));
    ({ row, position } = await refreshBill(tx, billId));
    await repriceItems(tx, row);
  }
  if (amt > position.rupeesDue + PAISA) throw new UserError(`That is more than what is due on this bill (${inr(position.rupeesDue)}).`);
  return { row, position };
}

// Each item's amount at the bill's rate, once a rate is fixed.
async function repriceItems(tx: Tx, row: typeof bill.$inferSelect) {
  const items = await tx.select().from(itemPurchased).where(eq(itemPurchased.bill, row.id));
  const standard = billStandard(row);
  for (const item of items) {
    const amt = lineFigures({
      grossWeight: item.grossWeight ?? 0, netWeight: item.netWeight ?? 0, melting: item.melting ?? 0,
      wastage: item.wastage ?? 0, making: item.making ?? 0, extraCharges: item.extraCharges ?? 0,
    }, standard, row.rate, row.finePure).amt;
    await tx.update(itemPurchased).set({ amt }).where(eq(itemPurchased.id, item.id));
  }
}

export async function addBillPayment(billId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const amt = round2(num(formData, "amt"));
  const mode = text(formData, "mode");

  if (!isUuid(billId)) return { error: "Bill not found." };
  if (amt <= 0) return { error: "Enter an amount above zero." };
  if (!isCashMode(mode)) return { error: "Choose how the supplier was paid." };

  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const { row } = await readyForRupees(tx, billId, amt, formData);
      const [payment] = await tx.insert(billPayment).values({ bill: billId, date, amt, mode }).returning();
      await recordCash(tx, {
        direction: "out",
        amt,
        location: locationFor(mode),
        sourceTable: "bill_payment",
        sourceId: payment.id,
        desc: "Payment to supplier on purchase bill",
        date,
      });
      await refreshBill(tx, billId);
      await logAudit(tx, user.id, { tableName: "bill_payment", recordId: payment.id, action: "insert", newValues: { ...payment, rate: row.rate } });
    });
  } catch (error) {
    return fail(error, "Could not record the payment.");
  }

  revalidatePurchases(billId);
  return { success: "Payment recorded." };
}

// Spend what the supplier owes the shop in rupees (their loan account) on one of their bills. No cash moves.
export async function payBillFromLoan(billId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const amt = round2(num(formData, "amt"));
  if (!isUuid(billId)) return { error: "Bill not found." };
  if (amt <= 0) return { error: "Enter an amount above zero." };

  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const { row } = await readyForRupees(tx, billId, amt, formData);
      if (!row.supplier) throw new UserError("This bill has no supplier.");
      const account = await loanAccountFor(tx, row.supplier);
      // Lock the account's lines so two payments cannot both fit in one balance.
      await tx.select({ id: loanEntry.id }).from(loanEntry).where(eq(loanEntry.loan, account)).for("update");
      const { balance } = await loanBalance(tx, row.supplier);
      if (amt > balance + PAISA) throw new UserError(`The supplier owes the shop only ${inr(balance)}.`);
      const [payment] = await tx.insert(billPayment).values({ bill: billId, date, amt, mode: "loan" }).returning();
      const [entry] = await tx.insert(loanEntry).values({
        loan: account, date, type: "repayment", amt, mode: "purchase", billPayment: payment.id,
        note: `Used on purchase bill of ${dateOnly(row.date)}`,
      }).returning();
      await refreshBill(tx, billId);
      await logAudit(tx, user.id, { tableName: "bill_payment", recordId: payment.id, action: "insert", newValues: { ...payment, loanEntry: entry.id } });
    });
  } catch (error) {
    return fail(error, "Could not use the supplier's loan money.");
  }

  revalidatePurchases(billId);
  return { success: "Paid out of the supplier's loan account." };
}

// Set, change or clear the day a bill's credit runs out. Counted in days, it is from the bill's own day.
export async function setBillDueDate(billId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  if (!isUuid(billId)) return { error: "Bill not found." };

  try {
    await db.transaction(async (tx) => {
      const [row] = await tx.select().from(bill).where(eq(bill.id, billId)).for("update");
      if (!row) throw new UserError("Bill not found.");
      const dueDate = parseDue(text(formData, "dueDate"), text(formData, "creditDays"), parseDbDate(row.date ?? row.createdAt).toISOString());
      await tx.update(bill).set({ dueDate, updatedAt: new Date() }).where(eq(bill.id, billId));
      await logAudit(tx, user.id, { tableName: "bill", recordId: billId, action: "update", oldValues: { dueDate: row.dueDate }, newValues: { dueDate } });
    });
  } catch (error) {
    return fail(error, "Could not save the due date.");
  }

  revalidatePath("/purchases");
  revalidatePath(`/purchases/${billId}`);
  revalidatePath("/dashboard");
  return { success: "Due date saved." };
}

// Fine handed over against a bill, already in the bill's standard. It takes grams off the fine
// owed; the rate does not come into it. Whatever is beyond what is owed (bullion cannot be cut to
// the milligram) is held by the supplier for the shop.
async function creditFine(tx: Tx, billId: string, fine: number, payment: Omit<typeof billPayment.$inferInsert, "bill" | "fineCredit">) {
  const { row, position } = await lockBill(tx, billId);
  if (position.gramsLeft <= MILLIGRAM) throw new UserError("No fine is owed on this bill; what is left is in rupees.");
  if (fine <= MILLIGRAM) throw new UserError("Enter a weight above zero.");
  const applied = round3(Math.min(fine, position.gramsLeft));
  const excess = round3(fine - applied);
  const [saved] = await tx.insert(billPayment).values({ ...payment, bill: billId, fineCredit: applied }).returning();
  if (excess > MILLIGRAM) {
    // Held in the bill's own bar standard.
    await tx.insert(supplierFineEntry).values({
      date: payment.date, supplier: row.supplier!, metal: row.metal ?? "Gold", standard: billStandard(row), type: "owed",
      weight: round3(convertStandard(excess, billFineStandard(row), billStandard(row))),
      mode: "excess", billPayment: saved.id, note: `Given beyond purchase bill of ${dateOnly(row.date)}`,
    });
  }
  await refreshBill(tx, billId);
  return { row, payment: saved, applied, excess: round3(convertStandard(excess, billFineStandard(row), billStandard(row))) };
}

const fineDone = (excess: number, what: string) => excess > MILLIGRAM
  ? `${what} recorded. ${grams(excess)} more than the bill owed is held by the supplier for the shop.`
  : `${what} recorded.`;

// Pay a supplier in fine bullion. No cash moves; the metal ledger goes down by all that was given.
export async function addBillFinePayment(billId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const weight = round3(num(formData, "weight"));
  const given = text(formData, "standard");
  if (!isUuid(billId)) return { error: "Bill not found." };
  if (weight <= 0) return { error: "Enter the fine weight given." };
  if (!isBullionStandard(given)) return { error: "Choose the standard of the metal given." };

  let excess = 0;
  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const [current] = await tx.select({ standard: bill.standard, finePure: bill.finePure }).from(bill).where(eq(bill.id, billId));
      if (!current) throw new UserError("Bill not found.");
      const fine = round3(convertStandard(weight, given, billFineStandard(current)));
      const done = await creditFine(tx, billId, fine, { date, mode: "fine", fineWeight: weight, standard: given });
      excess = done.excess;
      await recordMetal(tx, {
        metal: done.row.metal ?? "Gold", standard: given, direction: "out", weight,
        sourceTable: "bill_payment", sourceId: done.payment.id, desc: "Fine given to supplier against a bill", date,
      });
      await logAudit(tx, user.id, { tableName: "bill_payment", recordId: done.payment.id, action: "insert", newValues: { ...done.payment, excess } });
    });
  } catch (error) {
    return fail(error, "Could not record the fine payment.");
  }

  revalidatePurchases(billId);
  return { success: fineDone(excess, "Fine payment") };
}

// Pay a supplier in langdi. It is converted to fine of the standard chosen on the form, and that
// fine is then counted as the bill's fine is.
export async function addBillLangdiPayment(billId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const weight = round3(num(formData, "weight"));
  const testedPurity = round3(num(formData, "testedPurity"));
  const deduction = round3(num(formData, "deduction"));
  const standard = text(formData, "standard");
  if (!isUuid(billId)) return { error: "Bill not found." };
  if (weight <= 0) return { error: "Enter the langdi weight given." };
  if (!isStandard(standard)) return { error: "Choose the standard to convert the langdi to." };
  if (testedPurity <= 0 || testedPurity > 100) return { error: "Tested purity must be between 0 and 100." };
  if (deduction < 0 || deduction >= weight) return { error: "Refining deduction must be less than the weight." };
  const cutOrError = purityCutOf(formData.get("purityCut"), testedPurity);
  if ("error" in cutOrError) return cutOrError;
  const { cut } = cutOrError;
  const agreed = round3(testedPurity - cut);

  let excess = 0;
  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const [current] = await tx.select({ standard: bill.standard, finePure: bill.finePure }).from(bill).where(eq(bill.id, billId));
      if (!current) throw new UserError("Bill not found.");
      const fine = langdiToFine(weight, agreed, deduction, standard);
      const credit = round3(convertStandard(fine, standard, billFineStandard(current)));
      const done = await creditFine(tx, billId, credit, { date, mode: "langdi", fineWeight: fine, standard });
      excess = done.excess;
      await tx.insert(langdiLedger).values({
        date, metal: done.row.metal ?? "Gold", direction: "out", weight, testedPurity, purityCut: cut || null,
        refiningDeduction: deduction, fineWeight: fine, standard,
        sourceTable: "bill_payment", sourceId: done.payment.id, entity: done.row.supplier, desc: "Given to supplier against a bill",
      });
      await logAudit(tx, user.id, { tableName: "bill_payment", recordId: done.payment.id, action: "insert", newValues: { ...done.payment, langdiWeight: weight, testedPurity, purityCut: cut, deduction, excess } });
    });
  } catch (error) {
    return fail(error, "Could not record the langdi payment.");
  }

  revalidatePurchases(billId);
  return { success: fineDone(excess, "Langdi payment") };
}

// The fine one bucket of what a supplier holds for the shop, locked for the rest of the transaction.
async function lockFineHeld(tx: Tx, supplier: string, metal: string, standard: string) {
  await tx.select({ id: supplierFineEntry.id }).from(supplierFineEntry)
    .where(and(eq(supplierFineEntry.supplier, supplier), eq(supplierFineEntry.metal, metal), eq(supplierFineEntry.standard, standard)))
    .for("update");
  const [held] = (await fineHeld(tx, supplier, metal)).filter((row) => row.standard === standard);
  return held?.weight ?? 0;
}

// Spend fine the supplier holds for the shop on one of their bills. No metal moves.
export async function payBillFromFineHeld(billId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const weight = round3(num(formData, "weight"));
  const held = text(formData, "standard");
  if (!isUuid(billId)) return { error: "Bill not found." };
  if (weight <= 0) return { error: "Enter the fine to use." };
  if (!isStandard(held)) return { error: "Choose which fine to use." };

  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const { row, position } = await lockBill(tx, billId);
      if (!row.supplier) throw new UserError("This bill has no supplier.");
      const has = await lockFineHeld(tx, row.supplier, row.metal ?? "Gold", held);
      if (weight > has + MILLIGRAM) throw new UserError(`The supplier holds only ${grams(has)} of ${held} fine for the shop.`);
      const fine = round3(convertStandard(weight, held, billFineStandard(row)));
      if (fine > position.gramsLeft + MILLIGRAM) throw new UserError(`The bill owes only ${grams(position.gramsLeft)} fine.`);
      const done = await creditFine(tx, billId, fine, { date, mode: "fine_balance", fineWeight: weight, standard: held });
      await tx.insert(supplierFineEntry).values({
        date, supplier: row.supplier, metal: row.metal ?? "Gold", standard: held, type: "settled", weight, mode: "bill",
        billPayment: done.payment.id, note: `Used on purchase bill of ${dateOnly(row.date)}`,
      });
      await logAudit(tx, user.id, { tableName: "bill_payment", recordId: done.payment.id, action: "insert", newValues: done.payment });
    });
  } catch (error) {
    return fail(error, "Could not use the fine the supplier holds.");
  }

  revalidatePurchases(billId);
  return { success: "Paid out of the fine the supplier holds." };
}

// The supplier hands back fine they held for the shop: it comes into the metal stock.
export async function takeBackFineHeld(supplierId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const weight = round3(num(formData, "weight"));
  const [metal, standard] = text(formData, "held").split("|");
  if (!isUuid(supplierId)) return { error: "Supplier not found." };
  if (weight <= 0) return { error: "Enter the fine handed back." };
  if ((metal !== "Gold" && metal !== "Silver") || !isStandard(standard ?? "")) return { error: "Choose which fine was handed back." };

  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const has = await lockFineHeld(tx, supplierId, metal, standard);
      if (weight > has + MILLIGRAM) throw new UserError(`The supplier holds only ${grams(has)} of ${metal.toLowerCase()} ${standard} for the shop.`);
      const [entry] = await tx.insert(supplierFineEntry).values({
        date, supplier: supplierId, metal, standard, type: "settled", weight, mode: "returned", note: text(formData, "note") || null,
      }).returning();
      await recordMetal(tx, {
        metal, standard, direction: "in", weight,
        sourceTable: "supplier_fine_entry", sourceId: entry.id, desc: "Fine handed back by supplier", date,
      });
      await logAudit(tx, user.id, { tableName: "supplier_fine_entry", recordId: entry.id, action: "insert", newValues: entry });
    });
  } catch (error) {
    return fail(error, "Could not record the fine handed back.");
  }

  revalidatePath(`/parties/${supplierId}`);
  revalidatePath("/parties");
  revalidatePath("/metal");
  revalidatePath("/dashboard");
  return { success: "Fine taken back into stock." };
}
