import "server-only";
import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { entity } from "@/db/schema/entities";
import { lend, lendEntry, loan, loanEntry } from "@/db/schema/finance";
import { bill, billPayment, itemOrder, itemPurchased, itemRepairing, itemSale, itemSaleBill, itemSaleDetails, itemSaleMisc, itemStock, itemType, itemWeightChange, looseStockLedger, oldItem, saleReturn, supplierReturnUse } from "@/db/schema/sales";
import { billFineStandard, billStandard, tiedToSupplier } from "@/lib/purchase-bill";
import { convertStandard } from "@/lib/standards";
import { istDate, istTime, parseDbDate } from "@/lib/format";
import { listBcs } from "@/lib/bc";
import { CUSTOMER_TYPES } from "@/lib/entities";
import { balanceOf } from "@/lib/dues";
import { getCurrentRates } from "@/lib/ledger";
import { looseBalances, lotKey, type LooseLot } from "@/lib/loose";
import { miscBalances } from "@/lib/misc-stock";
import { oldLabelsByPiece } from "@/lib/piece-label";
import { round2, round3 } from "@/lib/pricing";
import { RETURN_DAYS, returnableLines } from "@/lib/sale-return";
import { supplierReturns } from "@/lib/supplier-return";
import { cashLedger } from "@/db/schema/ledger";

// What the sale and purchase bill forms choose from. Read here once, for the two places each
// form is shown: its own page, and the day book's popup.

export async function saleFormData(day: string, againstBill?: string) {
  const customers = await db
    .select({ id: entity.id, name: entity.name, type: entity.type, address: entity.address, gstin: entity.gstin, pan: entity.pan })
    .from(entity)
    .where(inArray(entity.type, CUSTOMER_TYPES))
    .orderBy(asc(entity.name));

  const oldLabels = await oldLabelsByPiece();
  const stocked = await db
    .select({
      id: itemStock.id,
      label: itemStock.label,
      typeName: itemType.name,
      metal: itemStock.metal,
      netWeight: itemStock.netWeight,
      grossWeight: itemStock.grossWeight,
      huid: itemStock.huid,
      melting: itemStock.melting,
      status: itemStock.status,
    })
    .from(itemStock)
    .leftJoin(itemType, eq(itemStock.itemType, itemType.id))
    .where(inArray(itemStock.status, ["stock", "on_approval"]))
    .orderBy(asc(itemType.name), asc(itemStock.label));

  const pieces = stocked.map((piece) => ({ ...piece, oldLabels: oldLabels.get(piece.id) }));

  // Undelivered orders whose piece has arrived and is available to bill.
  const made = await db
    .select({ order: itemOrder, stockId: itemStock.id })
    .from(itemOrder)
    .innerJoin(itemPurchased, eq(itemPurchased.order, itemOrder.id))
    .innerJoin(itemStock, eq(itemStock.item, itemPurchased.id))
    .where(ne(itemOrder.status, "dispatched"));
  const orders = [...new Set(made.map((row) => row.order.id))].map((orderId) => {
    const rows = made.filter((row) => row.order.id === orderId);
    const { order } = rows[0];
    return {
      id: order.id,
      customerId: order.customer,
      name: order.name,
      stockIds: rows.map((row) => row.stockId).filter((stockId) => pieces.some((piece) => piece.id === stockId)),
      advance: order.amtPaid ?? 0,
      bookedRate: order.rateBooked ? order.bookedRate : null,
    };
  }).filter((order) => order.stockIds.length > 0);

  // Loose metal (mani) that can be sold by weight: one choice per type and melting on hand.
  // A counted lot with no pieces left (only a leftover weight to be weighed off) cannot be sold from.
  const loose = (await looseBalances()).filter((row) => row.weight > 0 && (!row.counted || row.pieces > 0));

  // Misc items in hand (stones and the like), sold on the bill by quantity.
  const misc = (await miscBalances()).filter((row) => row.inHand > 0)
    .map((row) => ({ id: row.id, name: row.name ?? "Item", unit: row.unit, inHand: row.inHand }));

  // Every BC not yet used up: a matured one is spent on the bill, a running one is shown so the
  // counter can tell the customer when it matures.
  const bcs = (await listBcs()).filter((row) => row.status !== "used").map((row) => ({
    id: row.id,
    customerId: row.customer,
    cardNo: row.cardNo,
    balance: row.balance,
    matured: row.status === "ready",
    maturesOn: row.maturesOn,
    monthsPaid: row.monthsPaid,
    months: row.months,
  }));

  // Money the shop holds for each customer (their सावकारी account), which a bill can be paid out
  // of, and what each already owes (earlier bills, loan account, repairs), which a payment beyond
  // the bill goes to.
  const [heldRows, billRows, loanRows, repairRows] = await Promise.all([
    db.select({ customerId: lend.lender, amt: balanceOf(lendEntry.amt, lendEntry.type) })
      .from(lend)
      .innerJoin(lendEntry, eq(lendEntry.lend, lend.id))
      .groupBy(lend.lender),
    db.select({ customerId: itemSaleBill.customer, amt: sql<number>`sum(coalesce(${itemSaleBill.totalAmt}, 0) - coalesce(${itemSaleBill.paidAmt}, 0))`.mapWith(Number) })
      .from(itemSaleBill)
      .where(and(isNull(itemSaleBill.cancelledAt), sql`coalesce(${itemSaleBill.totalAmt}, 0) > coalesce(${itemSaleBill.paidAmt}, 0)`))
      .groupBy(itemSaleBill.customer),
    db.select({ customerId: loan.borrower, amt: balanceOf(loanEntry.amt, loanEntry.type) })
      .from(loan)
      .innerJoin(loanEntry, eq(loanEntry.loan, loan.id))
      .groupBy(loan.borrower),
    db.select({ customerId: itemRepairing.customer, amt: sql<number>`sum(coalesce(${itemRepairing.amt}, 0) - coalesce(${itemRepairing.paidAmt}, 0))`.mapWith(Number) })
      .from(itemRepairing)
      .where(sql`coalesce(${itemRepairing.amt}, 0) > coalesce(${itemRepairing.paidAmt}, 0)`)
      .groupBy(itemRepairing.customer),
  ]);
  const owing = (rows: { customerId: string | null; amt: number }[]) =>
    rows.flatMap((row) => (row.customerId && row.amt > 0 ? [{ customerId: row.customerId, amt: round2(row.amt) }] : []));
  const owed = new Map<string, number>();
  for (const row of owing([...billRows, ...loanRows, ...repairRows])) owed.set(row.customerId, round2((owed.get(row.customerId) ?? 0) + row.amt));

  // Lines of earlier bills that can be brought back against this one.
  const returnable = await returnableLines(day, againstBill);

  // A sale written up later is billed at its own day's rates.
  const rates = await getCurrentRates(day);
  return { customers, pieces, loose, misc, orders, bcs, held: owing(heldRows), udhari: [...owed].map(([customerId, amt]) => ({ customerId, amt })), returnable, returnDays: RETURN_DAYS, rates };
}

export async function purchaseFormData() {
  const suppliers = await db.select({ id: entity.id, name: entity.name }).from(entity).where(eq(entity.type, "supplier"));
  const itemTypes = await db.select({ id: itemType.id, name: itemType.name, metal: itemType.metal }).from(itemType).orderBy(asc(itemType.loose), asc(itemType.name));

  // Orders still waiting for their piece from the maker
  const orders = await db
    .select({ id: itemOrder.id, name: itemOrder.name, metal: itemOrder.metal, customerName: entity.name })
    .from(itemOrder)
    .leftJoin(entity, eq(itemOrder.customer, entity.id))
    .where(inArray(itemOrder.status, ["order taken", "being made"]));

  // Pieces sent back whose fine or labour has not yet come off a bill.
  const returns = await supplierReturns(db);

  return { suppliers, itemTypes, orders, returns };
}

// A purchase bill opened for correction: the form's lists, with the orders this bill's own items
// were made for put back, and the bill as it stands. Null for a bill not found.
export async function purchaseEditData(id: string) {
  const [row] = await db.select().from(bill).where(eq(bill.id, id));
  if (!row) return null;
  const lists = await purchaseFormData();

  const items = await db.select().from(itemPurchased).where(eq(itemPurchased.bill, id)).orderBy(asc(itemPurchased.createdAt), asc(itemPurchased.id));
  const ids = items.map((item) => item.id);
  const [pieces, loose, payments] = await Promise.all([
    ids.length ? db.select({ id: itemStock.item }).from(itemStock).where(inArray(itemStock.item, ids)) : [],
    ids.length ? db.select({ id: looseStockLedger.sourceId }).from(looseStockLedger).where(and(eq(looseStockLedger.sourceTable, "item_purchased"), inArray(looseStockLedger.sourceId, ids))) : [],
    db.select({
      payment: billPayment,
      withBill: sql<boolean>`${billPayment.mode} in ('cash', 'online') and date_trunc('milliseconds', ${billPayment.createdAt}) = date_trunc('milliseconds', ${bill.createdAt})`,
    }).from(billPayment).innerJoin(bill, eq(billPayment.bill, bill.id)).where(eq(billPayment.bill, id)),
  ]);
  const inShop = new Set([...pieces, ...loose].map((piece) => piece.id));

  const linked = items.map((item) => item.order).filter((order): order is string => Boolean(order));
  const ownOrders = linked.length
    ? await db.select({ id: itemOrder.id, name: itemOrder.name, metal: itemOrder.metal, customerName: entity.name })
      .from(itemOrder).leftJoin(entity, eq(itemOrder.customer, entity.id)).where(inArray(itemOrder.id, linked))
    : [];
  const orders = [...ownOrders, ...lists.orders.filter((order) => !linked.includes(order.id))];

  const first = payments.find((p) => p.withBill)?.payment;
  const later = payments.filter((p) => !p.withBill).map((p) => p.payment);
  const at = parseDbDate(row.date ?? row.createdAt);
  const tied = await tiedToSupplier(db, id);
  // As if this bill had taken nothing off yet, with which returns it did take.
  const returns = await supplierReturns(db, { exceptBill: id });
  const used = await db.select({ id: supplierReturnUse.supplierReturn }).from(supplierReturnUse).where(eq(supplierReturnUse.bill, id));

  return {
    bill: row,
    ...lists,
    orders,
    returns,
    edit: {
      id,
      usedReturns: used.map((row) => row.id),
      initial: {
        supplierId: row.supplier ?? "",
        metal: row.metal === "Silver" ? "Silver" as const : "Gold" as const,
        standard: billStandard(row),
        rate: row.rate && row.rate > 0 ? row.rate : null,
        adjustment: row.adjustment ?? 0,
        fineAdjustment: row.fineAdjustment ?? 0,
        billLabour: row.billLabour ?? 0,
        gst: Boolean(row.gstPct),
        date: istDate(at),
        time: istTime(at).slice(0, 5),
        paidAmt: first?.amt ?? 0,
        mode: first?.mode === "online" ? "online" as const : "cash" as const,
        items: items.map((item) => ({
          id: item.id,
          itemTypeId: item.itemType ?? "",
          grossWeight: item.grossWeight ?? 0,
          netWeight: item.netWeight ?? 0,
          melting: item.melting ?? 0,
          wastage: item.wastage ?? 0,
          making: item.making ?? 0,
          extraCharges: item.extraCharges ?? 0,
          orderId: item.order ?? undefined,
          inShop: inShop.has(item.id),
        })),
      },
      supplierLocked: inShop.size > 0
        ? "Some items are already in stock, so the supplier stays."
        : tied ? "Money or fine on this bill is set against the supplier's own accounts, so the supplier stays." : null,
      metalLocked: inShop.size > 0,
      oldFormula: !row.finePure,
      paidLater: {
        cash: round2(later.filter((p) => p.fineCredit === null).reduce((sum, p) => sum + (p.amt ?? 0), 0)),
        // In pure grams, as the form counts fine (an older bill's are in its standard until it is saved again).
        fine: round3(convertStandard(later.reduce((sum, p) => sum + (p.fineCredit ?? 0), 0), billFineStandard(row), "100")),
      },
    },
  };
}

// A sale bill opened for correction: the form's lists as for a new bill on the bill's day, with
// what this bill itself took put back (its pieces, loose weight, order, BC balance and money
// held), and the bill as it was entered, to start the form from. Null for a bill not found.
export async function saleEditData(id: string) {
  const [bill] = await db.select().from(itemSaleBill).where(eq(itemSaleBill.id, id));
  if (!bill) return null;
  const billAt = parseDbDate(bill.date ?? bill.createdAt);
  const day = istDate(billAt);
  const lists = await saleFormData(day, id);

  const [lines, miscLines, details, exchanged, lendUsed, returned, keptFromReturn, refund] = await Promise.all([
    db.select().from(itemSale).where(eq(itemSale.bill, id)).orderBy(asc(itemSale.createdAt)),
    db.select().from(itemSaleMisc).where(eq(itemSaleMisc.bill, id)).orderBy(asc(itemSaleMisc.createdAt)),
    db.select({
      detail: itemSaleDetails,
      // Paid along with the bill (written in the same moment), or received later.
      withBill: sql<boolean>`(${itemSaleDetails.mode} not in ('cash', 'online') and (${itemSaleDetails.returnBill} is null or ${itemSaleDetails.returnBill} = ${itemSaleDetails.sale})) or date_trunc('milliseconds', ${itemSaleDetails.createdAt}) = date_trunc('milliseconds', ${itemSaleBill.createdAt})`,
    }).from(itemSaleDetails).innerJoin(itemSaleBill, eq(itemSaleDetails.sale, itemSaleBill.id)).where(eq(itemSaleDetails.sale, id)),
    db.select().from(oldItem).where(eq(oldItem.saleBill, id)),
    db.select().from(lendEntry).where(and(eq(lendEntry.sale, id), eq(lendEntry.mode, "sale"))),
    db.select().from(saleReturn).where(eq(saleReturn.againstBill, id)).orderBy(asc(saleReturn.createdAt)),
    db.select().from(lendEntry).where(and(eq(lendEntry.sale, id), eq(lendEntry.mode, "sale_return"))),
    db.select().from(cashLedger).where(and(eq(cashLedger.sourceTable, "sale_return_refund"), eq(cashLedger.sourceId, id))),
  ]);
  const own = details.filter((row) => row.withBill).map((row) => row.detail);
  const later = details.filter((row) => !row.withBill).map((row) => row.detail);
  const money = own.filter((row) => row.mode === "cash" || row.mode === "online");
  const fromLend = round2(lendUsed.reduce((sum, row) => sum + (row.amt ?? 0), 0));

  // The bill's pieces, sold, are not in the stock list: put them in.
  const stockIds = lines.map((line) => line.item).filter((item): item is string => !!item);
  const ownPieces = stockIds.length === 0 ? [] : await db
    .select({
      id: itemStock.id, label: itemStock.label, typeName: itemType.name, metal: itemStock.metal, netWeight: itemStock.netWeight,
      grossWeight: itemStock.grossWeight, huid: itemStock.huid, melting: itemStock.melting, status: itemStock.status,
    })
    .from(itemStock)
    .leftJoin(itemType, eq(itemStock.itemType, itemType.id))
    .where(inArray(itemStock.id, stockIds));
  const oldLabels = await oldLabelsByPiece();
  const pieces = [...ownPieces.map((piece) => ({ ...piece, oldLabels: oldLabels.get(piece.id) })), ...lists.pieces.filter((piece) => !stockIds.includes(piece.id))];

  // Loose lots with this bill's weight and pieces back in them.
  const looseLines = lines.filter((line) => !line.item && line.itemType);
  const lots = await looseBalances();
  const types = looseLines.length === 0 ? [] : await db.select().from(itemType).where(inArray(itemType.id, [...new Set(looseLines.map((line) => line.itemType!))]));
  for (const line of looseLines) {
    const terms = { itemTypeId: line.itemType!, melting: line.melting ?? 0, wastage: line.lotWastage ?? 0, making: line.lotMaking ?? 0 };
    let lot: LooseLot | undefined = lots.find((row) => lotKey(row) === lotKey(terms));
    if (!lot) {
      const type = types.find((row) => row.id === terms.itemTypeId);
      lot = { ...terms, typeName: type?.name ?? "Loose", metal: type?.metal ?? null, piecesPerGram: type?.piecesPerGram ?? null, counted: type?.counted ?? false, weight: 0, pieces: 0, leftover: false };
      lots.push(lot);
    }
    lot.weight = round3(lot.weight + (line.weight ?? 0));
    lot.pieces += line.pieces ?? 0;
  }
  const loose = lots.filter((row) => row.weight > 0 && (!row.counted || row.pieces > 0));

  // Misc items with this bill's quantity back in them.
  const misc = lists.misc.map((row) => ({ ...row }));
  if (miscLines.length > 0) {
    const all = await miscBalances(db, [...new Set(miscLines.map((line) => line.item))]);
    for (const line of miscLines) {
      const listed = misc.find((row) => row.id === line.item);
      if (listed) listed.inHand = round3(listed.inHand + line.qty);
      else {
        const row = all.find((item) => item.id === line.item);
        misc.push({ id: line.item, name: row?.name ?? "Item", unit: row?.unit ?? null, inHand: round3((row?.inHand ?? 0) + line.qty) });
      }
    }
  }

  // The order this bill delivered, open again for it.
  let orders = lists.orders;
  if (bill.order) {
    const [order] = await db.select().from(itemOrder).where(eq(itemOrder.id, bill.order));
    const made = await db.select({ id: itemStock.id }).from(itemStock)
      .innerJoin(itemPurchased, eq(itemStock.item, itemPurchased.id))
      .where(eq(itemPurchased.order, bill.order));
    if (order) {
      orders = [{
        id: order.id, customerId: order.customer, name: order.name,
        stockIds: made.map((row) => row.id).filter((stockId) => pieces.some((piece) => piece.id === stockId)),
        advance: order.amtPaid ?? 0, bookedRate: order.rateBooked ? order.bookedRate : null,
      }, ...orders.filter((row) => row.id !== order.id)];
    }
  }

  // What this bill spent from a BC is on it again; a BC it used up is shown again.
  const spentHere = own.filter((row) => row.mode === "bc" && row.bc);
  const allBcs = spentHere.length === 0 ? [] : await listBcs();
  const bcs = [...lists.bcs];
  for (const use of spentHere) {
    const listed = bcs.find((row) => row.id === use.bc);
    if (listed) listed.balance = round2(listed.balance + (use.amtPaid ?? 0));
    else {
      const row = allBcs.find((b) => b.id === use.bc);
      if (row) bcs.push({ id: row.id, customerId: row.customer, cardNo: row.cardNo, balance: round2(row.balance + (use.amtPaid ?? 0)), matured: true, maturesOn: row.maturesOn, monthsPaid: row.monthsPaid, months: row.months });
    }
  }
  const held = lists.held.map((row) => ({ ...row }));
  if (fromLend > 0 && bill.customer) {
    const row = held.find((h) => h.customerId === bill.customer);
    if (row) row.amt = round2(row.amt + fromLend);
    else held.push({ customerId: bill.customer, amt: fromLend });
  }

  const paidOn = money[0]?.date ? istDate(parseDbDate(money[0].date)) : day;
  const initial = {
    customerId: bill.customer ?? "",
    orderId: bill.order ?? "",
    lines: lines.filter((line) => line.item).map((line) => ({ stockId: line.item!, rate: line.rate ?? 0, makingPct: line.makingPct ?? 0, weight: line.soldWeight })),
    looseLines: looseLines.map((line) => ({
      itemTypeId: line.itemType!, melting: line.melting ?? 0, wastage: line.lotWastage ?? 0, making: line.lotMaking ?? 0,
      weight: line.weight ?? 0, pieces: line.pieces ?? null, rate: line.rate ?? 0, makingPct: line.makingPct ?? 0,
    })),
    misc: miscLines.map((line) => ({ itemId: line.item, qty: line.qty, unitPrice: line.unitPrice })),
    oldGold: exchanged.map((old) => ({ metal: old.metal ?? "Gold", weight: old.weight ?? 0, melting: old.melting ?? 0, amt: old.amt ?? 0 })),
    bcUse: Object.fromEntries(spentHere.map((use) => [use.bc!, use.amtPaid ?? 0])),
    fromLend,
    discount: bill.discount ?? 0,
    gst: Boolean(bill.gstPct),
    paidAmt: round2(money.reduce((sum, row) => sum + (row.amtPaid ?? 0), 0)),
    mode: money[0]?.mode ?? "cash",
    day,
    time: istTime(billAt).slice(0, 5),
    paymentDate: paidOn !== day ? paidOn : "",
    laterPaid: round2(later.reduce((sum, row) => sum + (row.amtPaid ?? 0), 0)),
    // A piece brought back starts at its weight in stock now.
    returns: returned.map((row) => ({ lineId: row.line, amt: row.amt, weight: lists.returnable.find((line) => line.lineId === row.line)?.tagWeight ?? null })),
    // Credit over: kept as सावकारी unless it was paid back.
    returnExcess: keptFromReturn.length === 0 && refund[0] ? (refund[0].location === "vault" ? "cash" as const : "online" as const) : "lend" as const,
  };
  // A piece on this bill returned on a later one: the bill is corrected only after that one.
  const [returnedFrom] = await db.select({ date: saleReturn.date, againstBill: saleReturn.againstBill }).from(saleReturn).where(eq(saleReturn.fromBill, id)).limit(1);
  // The earlier bills' balances as they were before this bill's credit paid them.
  const paidByThis = await db.select({ sale: itemSaleDetails.sale, amt: itemSaleDetails.amtPaid }).from(itemSaleDetails)
    .where(and(eq(itemSaleDetails.returnBill, id), ne(itemSaleDetails.sale, id)));
  // And the pieces' weights before this bill took them back.
  const reweighed = await db.select().from(itemWeightChange).where(eq(itemWeightChange.againstBill, id));
  const returnable = lists.returnable.map((row) => ({
    ...row,
    tagWeight: reweighed.find((change) => change.item === row.stockId)?.oldNet ?? row.tagWeight,
    billDue: round2(row.billDue + paidByThis.filter((paid) => paid.sale === row.billId).reduce((sum, paid) => sum + (paid.amt ?? 0), 0)),
  }));
  return { bill, ...lists, pieces, loose, misc, orders, bcs, held, returnable, returnedFrom: returnedFrom ?? null, initial };
}
