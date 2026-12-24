"use server";

import { and, eq, isNull, sql } from "drizzle-orm";
import { isBullionStandard, isStandard, recordMetal } from "@/lib/metal";
import { convertStandard, fineStandardOf, Standard } from "@/lib/standards";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { entity } from "@/db/schema/entities";
import {
  bill,
  billPayment,
  itemApproval,
  itemPurchased,
  itemStock,
  itemType,
  langdiLedger,
  looseStockLedger,
  supplierReturn,
  supplierReturnSettlement,
} from "@/db/schema/sales";
import { getCurrentUser, logAudit } from "@/lib/dal";
import { huidOf, nextLabel } from "@/lib/entities";
import { entryDate, fail, FormState, isUuid, num, text, UserError } from "@/lib/form";
import { isCashMode, locationFor, recordCash } from "@/lib/ledger";
import { closeEmptyLot, looseBalances, looseOfPurchase, lotKey, lotTerms, recordLoose } from "@/lib/loose";
import { round2, round3 } from "@/lib/pricing";
import { setPieceWeight } from "@/lib/piece-weight";
import { inr } from "@/lib/format";
import { lockBill, refreshBill } from "@/lib/purchase-bill";
import { checkPiecesInStockOn, lesserLot, notBefore, shopDay } from "@/lib/stock-dates";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function revalidateStock(stockId: string) {
  revalidatePath("/inventory");
  revalidatePath(`/inventory/${stockId}`);
  revalidatePath("/dashboard");
}

// Moves a piece between statuses; fails if someone else has already moved it.
async function moveStock(tx: Tx, stockId: string, from: string, to: string) {
  const [piece] = await tx.update(itemStock)
    .set({ status: to, updatedAt: new Date() })
    .where(and(eq(itemStock.id, stockId), eq(itemStock.status, from)))
    .returning();
  if (!piece) throw new UserError("This piece has already been moved. Reload the page.");
  return piece;
}

// Labelling: a purchased item becomes a piece in the shop and gets its label number. The form starts from
// what the bill said, but what is saved here is the shop's own record; the bill is left as it was.
export async function addPurchasedToStock(itemId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const itemTypeId = text(formData, "itemType");
  const grossWeight = round3(num(formData, "grossWeight"));
  const netWeight = round3(num(formData, "netWeight")) || grossWeight;
  const melting = round3(num(formData, "melting"));

  if (!isUuid(itemId)) return { error: "Purchased item not found." };
  if (!isUuid(itemTypeId)) return { error: "Choose an item type." };
  if (grossWeight <= 0 || netWeight > grossWeight) return { error: "Enter the gross weight; net weight cannot be more than gross." };
  if (melting <= 0 || melting > 100) return { error: "Melting must be between 0 and 100." };

  let billId: string | undefined;
  let orderId: string | undefined;
  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      // Lock the purchased item so it cannot be labelled twice at once.
      const [purchased] = await tx.select().from(itemPurchased).where(eq(itemPurchased.id, itemId)).for("update");
      if (!purchased?.bill) throw new UserError("Purchased item not found.");
      billId = purchased.bill;
      orderId = purchased.order ?? undefined;

      const [existing] = await tx.select({ id: itemStock.id }).from(itemStock).where(eq(itemStock.item, itemId));
      const [inLoose] = await tx.select({ id: looseStockLedger.id }).from(looseStockLedger).where(looseOfPurchase(itemId));
      if (existing || inLoose) throw new UserError("This item is already in stock.");
      const huid = await huidOf(tx, formData);

      const [purchase] = await tx.select({ metal: bill.metal, date: bill.date }).from(bill).where(eq(bill.id, purchased.bill));
      notBefore(date, purchase?.date, (day) => `This item was bought on ${day}. It cannot go into stock before the day of its bill.`);
      const { label, metal } = await nextLabel(tx, itemTypeId);
      if (metal !== purchase?.metal) throw new UserError(`Choose a ${purchase?.metal?.toLowerCase() ?? "matching"} item type; the bill is for ${purchase?.metal ?? "another metal"}.`);

      const [piece] = await tx.insert(itemStock).values({
        date,
        itemType: itemTypeId, metal, grossWeight, netWeight, melting,
        huid, label, status: "stock", item: itemId,
      }).returning();
      await logAudit(tx, user.id, { tableName: "item_stock", recordId: piece.id, action: "insert", newValues: piece });
    });
  } catch (error) {
    return fail(error, "Could not add the item to stock.");
  }

  revalidatePath("/inventory");
  revalidatePath("/inventory/label");
  revalidatePath(`/inventory/label/${itemId}`);
  revalidatePath("/purchases");
  if (billId) revalidatePath(`/purchases/${billId}`);
  if (orderId) revalidatePath(`/orders/${orderId}`);
  revalidatePath("/dashboard");
  return { success: "Added to stock." };
}

// A purchased item of a loose type (mani) is not labelled: its weight goes into the loose stock of
// its type, at the melting it came in at. As with a piece, the weight saved is the shop's own.
export async function addPurchasedToLoose(itemId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const itemTypeId = text(formData, "itemType");
  const weight = round3(num(formData, "weight"));
  const melting = round3(num(formData, "melting"));
  const wastage = round3(num(formData, "wastage"));
  const making = round2(num(formData, "making"));
  const pieces = num(formData, "pieces");

  if (!isUuid(itemId)) return { error: "Purchased item not found." };
  if (!isUuid(itemTypeId)) return { error: "Choose an item type." };
  if (weight <= 0) return { error: "Enter the weight on the scale." };
  if (melting <= 0 || melting > 100) return { error: "Melting must be between 0 and 100." };
  if (wastage < 0 || wastage > 100 || making < 0) return { error: "Wastage and making cannot be below zero." };

  let billId: string | undefined;
  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      // Lock the purchased item so it cannot be added twice at once.
      const [purchased] = await tx.select().from(itemPurchased).where(eq(itemPurchased.id, itemId)).for("update");
      if (!purchased?.bill) throw new UserError("Purchased item not found.");
      billId = purchased.bill;

      const [existing] = await tx.select({ id: itemStock.id }).from(itemStock).where(eq(itemStock.item, itemId));
      const [inLoose] = await tx.select({ id: looseStockLedger.id }).from(looseStockLedger).where(looseOfPurchase(itemId));
      if (existing || inLoose) throw new UserError("This item is already in stock.");

      const [purchase] = await tx.select({ metal: bill.metal, date: bill.date }).from(bill).where(eq(bill.id, purchased.bill));
      notBefore(date, purchase?.date, (day) => `This item was bought on ${day}. It cannot go into stock before the day of its bill.`);
      const [type] = await tx.select().from(itemType).where(eq(itemType.id, itemTypeId));
      if (!type?.loose) throw new UserError("Choose an item type that is kept loose by weight.");
      if (type.metal !== purchase?.metal) throw new UserError(`Choose a ${purchase?.metal?.toLowerCase() ?? "matching"} item type; the bill is for ${purchase?.metal ?? "another metal"}.`);

      if (type.counted && !(Number.isInteger(pieces) && pieces > 0)) throw new UserError(`${type.name} is counted in pieces: enter how many pieces came in.`);

      const entry = await recordLoose(tx, {
        itemType: itemTypeId, melting, wastage, making, direction: "in", weight, pieces: type.counted ? pieces : null,
        sourceTable: "item_purchased", sourceId: itemId, desc: "Bought from supplier", date,
      });
      await logAudit(tx, user.id, { tableName: "loose_stock_ledger", recordId: entry.id, action: "insert", newValues: entry });
    });
  } catch (error) {
    return fail(error, "Could not add the item to loose stock.");
  }

  revalidatePath("/inventory");
  revalidatePath(`/inventory/loose/${itemTypeId}`);
  revalidatePath("/inventory/label");
  revalidatePath(`/inventory/label/${itemId}`);
  revalidatePath("/purchases");
  if (billId) revalidatePath(`/purchases/${billId}`);
  revalidatePath("/dashboard");
  return { success: "Added to loose stock." };
}

// The lot weighed in a stock check or write-off, sent from the form as "melting|wastage|making".
function lotFrom(itemTypeId: string, formData: FormData) {
  const [melting, wastage, making] = text(formData, "lot").split("|").map(Number);
  if (![melting, wastage, making].every(Number.isFinite) || melting <= 0 || melting > 100) return null;
  return { itemTypeId, melting: round3(melting), wastage: round3(wastage), making: round2(making) };
}

// Stock check: one lot is weighed (and, for a counted type, counted) and the book is brought to
// what was found. Each difference is written as its own entry, so a loss stays visible.
export async function checkLooseStock(itemTypeId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const lot = lotFrom(itemTypeId, formData);
  const counted = round3(num(formData, "weight"));
  const countedPieces = num(formData, "pieces");
  const note = text(formData, "note");

  if (!isUuid(itemTypeId)) return { error: "Item type not found." };
  if (!lot) return { error: "Choose the lot that was weighed." };
  if (text(formData, "weight") === "" || counted < 0) return { error: "Enter the weight on the scale." };

  const changes: string[] = [];
  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      // Lock the type so a sale cannot change the balance while it is being corrected.
      const [type] = await tx.select().from(itemType).where(eq(itemType.id, itemTypeId)).for("update");
      if (!type?.loose) throw new UserError("Item type not found.");
      if (type.counted && (text(formData, "pieces") === "" || !Number.isInteger(countedPieces) || countedPieces < 0)) {
        throw new UserError("Enter how many pieces are in the box.");
      }

      const found = (await looseBalances(tx, [itemTypeId])).find((row) => lotKey(row) === lotKey(lot));
      const weightGap = round3(counted - (found?.weight ?? 0));
      const pieceGap = type.counted ? countedPieces - (found?.pieces ?? 0) : 0;
      const terms = { itemType: itemTypeId, melting: lot.melting, wastage: lot.wastage, making: lot.making, sourceTable: "stock_check", date };
      const why = (more: boolean) => note || (more ? "Stock check: more than the book" : "Stock check: short of the book");
      // Weight and pieces can be out in opposite directions, so each gets its own entry then.
      const moves: { direction: "in" | "out"; weight: number; pieces: number | null }[] = [];
      if (weightGap !== 0 && pieceGap !== 0 && Math.sign(weightGap) === Math.sign(pieceGap)) {
        moves.push({ direction: weightGap > 0 ? "in" : "out", weight: Math.abs(weightGap), pieces: Math.abs(pieceGap) });
      } else {
        if (weightGap !== 0) moves.push({ direction: weightGap > 0 ? "in" : "out", weight: Math.abs(weightGap), pieces: null });
        if (pieceGap !== 0) moves.push({ direction: pieceGap > 0 ? "in" : "out", weight: 0, pieces: Math.abs(pieceGap) });
      }
      for (const move of moves) {
        const entry = await recordLoose(tx, { ...terms, ...move, desc: why(move.direction === "in") });
        await logAudit(tx, user.id, {
          tableName: "loose_stock_ledger", recordId: entry.id, action: "insert",
          newValues: { ...entry, bookWeight: found?.weight ?? 0, countedWeight: counted, bookPieces: found?.pieces ?? 0, countedPieces: type.counted ? countedPieces : undefined },
        });
      }
      if (weightGap !== 0) changes.push(`${weightGap > 0 ? "+" : "−"}${Math.abs(weightGap)} g`);
      if (pieceGap !== 0) changes.push(`${pieceGap > 0 ? "+" : "−"}${Math.abs(pieceGap)} pcs`);
    });
  } catch (error) {
    return fail(error, "Could not record the stock check.");
  }

  revalidatePath("/inventory");
  revalidatePath(`/inventory/loose/${itemTypeId}`);
  revalidatePath("/dashboard");
  if (changes.length === 0) return { success: "The book already matches the box." };
  return { success: `Stock corrected by ${changes.join(" and ")}.` };
}

// A counted lot whose pieces are all gone but whose book still shows weight beyond the automatic
// write-off limit: someone has weighed it and writes the leftover off by hand, with a reason.
export async function writeOffLooseLeftover(itemTypeId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const lot = lotFrom(itemTypeId, formData);
  const reason = text(formData, "reason");
  if (!isUuid(itemTypeId) || !lot) return { error: "Choose the lot." };
  if (!reason) return { error: "Write why the leftover is written off." };

  let gone = 0;
  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const [type] = await tx.select().from(itemType).where(eq(itemType.id, itemTypeId)).for("update");
      if (!type?.loose) throw new UserError("Item type not found.");
      const found = (await looseBalances(tx, [itemTypeId])).find((row) => lotKey(row) === lotKey(lot));
      if (!found?.leftover) throw new UserError("That lot has no leftover to write off. Use the stock check instead.");
      gone = found.weight;
      const entry = await recordLoose(tx, {
        itemType: itemTypeId, melting: lot.melting, wastage: lot.wastage, making: lot.making,
        direction: gone > 0 ? "out" : "in", weight: Math.abs(gone),
        sourceTable: "weighing_difference", desc: `Leftover written off: ${reason}`, date,
      });
      await logAudit(tx, user.id, {
        tableName: "loose_stock_ledger", recordId: entry.id, action: "insert",
        newValues: { ...entry, lot: `${type.name} ${lotTerms(lot)}`, bookWeight: gone },
      });
    });
  } catch (error) {
    return fail(error, "Could not write off the leftover.");
  }

  revalidatePath("/inventory");
  revalidatePath(`/inventory/loose/${itemTypeId}`);
  revalidatePath("/dashboard");
  return { success: `${Math.abs(gone)} g written off; the lot is closed.` };
}

// Coins, biscuits and slabs of fine metal are kept as loose stock so they can be sold on a bill.
// When one is to be handed to a supplier instead, it is moved here into the fine metal ledger, so the
// bill's "Pay in fine" can draw on it. Only a gold or silver lot at exactly 99.5 or 99.9 melting can
// move: its grams go into that standard unchanged. No sale and no cash is recorded.
export async function moveLooseToMetal(itemTypeId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const lot = lotFrom(itemTypeId, formData);
  const weight = round3(num(formData, "weight"));
  const pieces = num(formData, "pieces");
  if (!isUuid(itemTypeId)) return { error: "Item type not found." };
  if (!lot) return { error: "Choose the lot." };
  if (weight <= 0) return { error: "Enter the weight being moved." };
  const standard = fineStandardOf(lot.melting);
  if (!standard) return { error: "Only a lot at 99.5 or 99.9 melting can be moved to fine metal." };

  let moved = "";
  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      // Lock the type so a sale cannot take the same pieces at the same time.
      const [type] = await tx.select().from(itemType).where(eq(itemType.id, itemTypeId)).for("update");
      if (!type?.loose) throw new UserError("Item type not found.");
      if (type.metal !== "Gold" && type.metal !== "Silver") throw new UserError("Only gold or silver can be moved to fine metal.");
      if (type.counted && (!Number.isInteger(pieces) || pieces <= 0)) throw new UserError("Enter how many pieces are being moved.");

      // Moved with an earlier date, only what the lot held on that day can go.
      const found = lesserLot(
        (await looseBalances(tx, [itemTypeId])).find((row) => lotKey(row) === lotKey(lot)),
        (await looseBalances(tx, [itemTypeId], shopDay(date))).find((row) => lotKey(row) === lotKey(lot)),
      );
      if (!found || weight > found.weight) throw new UserError(`That lot has only ${found?.weight ?? 0} g in stock.`);
      if (type.counted && pieces > found.pieces) throw new UserError(`That lot has only ${found.pieces} pieces in stock.`);

      const what = `${type.counted ? `${pieces} pcs, ` : ""}${weight} g ${type.name}`;
      const entry = await recordLoose(tx, {
        itemType: itemTypeId, melting: lot.melting, wastage: lot.wastage, making: lot.making,
        direction: "out", weight, pieces: type.counted ? pieces : null,
        sourceTable: "metal_transfer", desc: `Moved to fine ${type.metal} ${standard}`, date,
      });
      const metal = await recordMetal(tx, {
        metal: type.metal, standard, direction: "in", weight,
        sourceTable: "loose_stock_ledger", sourceId: entry.id, desc: `Moved from stock: ${what}`, date,
      });
      // The last piece gone: a scale leftover within the limit is written off, as on a sale.
      if (type.counted && pieces === found.pieces) await closeEmptyLot(tx, lot, date, entry.id);
      await logAudit(tx, user.id, {
        tableName: "loose_stock_ledger", recordId: entry.id, action: "insert",
        newValues: { ...entry, lot: `${type.name} ${lotTerms(lot)}`, metalEntry: metal.id, standard },
      });
      moved = `${what} moved to fine ${type.metal} ${standard}.`;
    });
  } catch (error) {
    return fail(error, "Could not move the stock to fine metal.");
  }

  revalidatePath("/inventory");
  revalidatePath(`/inventory/loose/${itemTypeId}`);
  revalidatePath("/metal");
  revalidatePath("/dashboard");
  return { success: moved };
}

// Whether a loose type is kept by piece count as well as weight (phuli, nath) or by weight alone.
export async function setLooseCounted(itemTypeId: string, counted: boolean): Promise<FormState> {
  const user = await getCurrentUser();
  if (!isUuid(itemTypeId)) return { error: "Item type not found." };
  try {
    const [before] = await db.select().from(itemType).where(eq(itemType.id, itemTypeId));
    if (!before?.loose) return { error: "Item type not found." };
    if (before.counted === counted) return { success: "No change." };
    await db.update(itemType).set({ counted, updatedAt: new Date() }).where(eq(itemType.id, itemTypeId));
    await logAudit(db, user.id, { tableName: "item_type", recordId: itemTypeId, action: "update", oldValues: { counted: before.counted }, newValues: { counted } });
  } catch (error) {
    return fail(error, "Could not change the setting.");
  }
  revalidatePath("/inventory");
  revalidatePath(`/inventory/loose/${itemTypeId}`);
  return { success: counted ? "Now counted in pieces as well as weight." : "Now kept by weight alone." };
}

// The owner's correction of a piece's weight in stock: a kadi lost in the shop, or a piece taken
// back before returns were weighed.
export async function correctWeight(stockId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  if (user.role !== "owner") return { error: "Only the owner can correct a weight." };
  if (!isUuid(stockId)) return { error: "Piece not found." };
  const reason = text(formData, "reason");
  if (!reason) return { error: "Write why the weight is changed." };

  let changed = false;
  try {
    changed = await db.transaction((tx) => setPieceWeight(tx, user.id, { stockId, weight: num(formData, "weight"), date: new Date().toISOString(), reason }));
  } catch (error) {
    return fail(error, "Could not save the weight.");
  }
  if (!changed) return { success: "No change." };
  revalidateStock(stockId);
  return { success: "Weight saved. Write a new tag for the piece." };
}

// The HUID can be put on, corrected or taken off at any point in a piece's life, sold or melted
// included: hallmarking often comes back after the piece was labelled.
export async function setHuid(stockId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  if (!isUuid(stockId)) return { error: "Piece not found." };

  let done = "HUID saved.";
  try {
    await db.transaction(async (tx) => {
      const [piece] = await tx.select({ huid: itemStock.huid }).from(itemStock).where(eq(itemStock.id, stockId)).for("update");
      if (!piece) throw new UserError("Piece not found.");
      const huid = await huidOf(tx, formData, stockId);
      if (huid === piece.huid) {
        done = "No change.";
        return;
      }
      if (!huid) done = "HUID removed.";
      await tx.update(itemStock).set({ huid, updatedAt: new Date() }).where(eq(itemStock.id, stockId));
      await logAudit(tx, user.id, { tableName: "item_stock", recordId: stockId, action: "update", oldValues: { huid: piece.huid }, newValues: { huid } });
    });
  } catch (error) {
    return fail(error, "Could not save the HUID.");
  }

  revalidateStock(stockId);
  return { success: done };
}

export async function sendOnApproval(stockId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const entityId = text(formData, "entity");
  const newName = text(formData, "newName");
  const newContact = text(formData, "newContact");
  const note = text(formData, "note");

  if (!isUuid(stockId)) return { error: "Piece not found." };
  if (!newName && !isUuid(entityId)) return { error: "Choose who is taking the piece, or enter a new customer." };

  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      let holder = entityId;
      if (newName) {
        const [customer] = await tx.insert(entity).values({ name: newName, type: "customer", contact: newContact || null }).returning();
        await logAudit(tx, user.id, { tableName: "entity", recordId: customer.id, action: "insert", newValues: customer });
        holder = customer.id;
      }

      await moveStock(tx, stockId, "stock", "on_approval");
      await checkPiecesInStockOn(tx, [stockId], date);
      const [approval] = await tx.insert(itemApproval).values({
        item: stockId,
        entity: holder,
        dateOut: date,
        note: note || null,
      }).returning();
      await logAudit(tx, user.id, { tableName: "item_approval", recordId: approval.id, action: "insert", newValues: approval });
    });
  } catch (error) {
    return fail(error, "Could not send the piece on approval.");
  }

  revalidateStock(stockId);
  return { success: "Piece sent on approval." };
}

export async function returnFromApproval(stockId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  if (!isUuid(stockId)) return { error: "Piece not found." };

  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      await moveStock(tx, stockId, "on_approval", "stock");
      const [approval] = await tx.update(itemApproval)
        .set({ dateBack: date, outcome: "returned", updatedAt: new Date() })
        .where(and(eq(itemApproval.item, stockId), isNull(itemApproval.dateBack)))
        .returning();
      if (approval) {
        await logAudit(tx, user.id, { tableName: "item_approval", recordId: approval.id, action: "update", newValues: approval });
      }
    });
  } catch (error) {
    return fail(error, "Could not mark the piece as returned.");
  }

  revalidateStock(stockId);
  return { success: "Piece is back in stock." };
}

// The original bill is left untouched; the return is settled separately.
export async function returnToSupplier(stockId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const amt = round2(num(formData, "amt"));
  const fine = round3(num(formData, "fine"));

  if (!isUuid(stockId)) return { error: "Piece not found." };
  if (amt <= 0) return { error: "Enter the value the supplier is taking it back at." };
  if (fine < 0) return { error: "Fine weight cannot be negative." };

  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const piece = await moveStock(tx, stockId, "stock", "returned_to_supplier");
      await checkPiecesInStockOn(tx, [stockId], date);
      if (!piece.item) throw new UserError("Only pieces bought from a supplier can be returned to one.");

      const [purchase] = await tx
        .select({ billId: bill.id, supplier: bill.supplier })
        .from(itemPurchased)
        .innerJoin(bill, eq(itemPurchased.bill, bill.id))
        .where(eq(itemPurchased.id, piece.item));
      if (!purchase?.supplier) throw new UserError("The purchase bill for this piece has no supplier.");

      const [row] = await tx.insert(supplierReturn).values({
        date,
        supplier: purchase.supplier,
        item: stockId,
        bill: purchase.billId,
        amt,
        fine,
      }).returning();
      await logAudit(tx, user.id, { tableName: "supplier_return", recordId: row.id, action: "insert", newValues: row });
    });
  } catch (error) {
    return fail(error, "Could not record the return.");
  }

  revalidateStock(stockId);
  return { success: "Piece returned to supplier." };
}

export async function settleSupplierReturn(returnId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const amt = round2(num(formData, "amt"));
  const mode = text(formData, "mode");

  if (!isUuid(returnId)) return { error: "Return not found." };
  if (amt <= 0) return { error: "Enter an amount above zero." };
  if (!isCashMode(mode)) return { error: "Choose how the supplier paid." };

  let stockId: string | undefined;
  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      // Lock the return so two settlements cannot both fit in the same balance.
      const [ret] = await tx.select().from(supplierReturn).where(eq(supplierReturn.id, returnId)).for("update");
      if (!ret) throw new UserError("Return not found.");
      stockId = ret.item;

      const [{ settled }] = await tx
        .select({ settled: sql<number>`coalesce(sum(${supplierReturnSettlement.amt}), 0)`.mapWith(Number) })
        .from(supplierReturnSettlement)
        .where(eq(supplierReturnSettlement.supplierReturn, returnId));
      if (amt > round2((ret.amt ?? 0) - settled)) throw new UserError("That is more than what the supplier still owes for this return.");

      const [row] = await tx.insert(supplierReturnSettlement).values({
        supplierReturn: returnId,
        date,
        mode,
        amt,
      }).returning();
      await recordCash(tx, {
        direction: "in",
        amt,
        location: locationFor(mode),
        sourceTable: "supplier_return_settlement",
        sourceId: row.id,
        desc: "Supplier settled a returned piece",
        date,
      });
      await logAudit(tx, user.id, { tableName: "supplier_return_settlement", recordId: row.id, action: "insert", newValues: row });
    });
  } catch (error) {
    return fail(error, "Could not record the settlement.");
  }

  if (stockId) revalidatePath(`/inventory/${stockId}`);
  revalidatePath("/ledgers");
  revalidatePath("/daybook");
  revalidatePath("/dashboard");
  return { success: "Settlement recorded." };
}

// A melted piece leaves stock and enters the langdi ledger by weight.
export async function meltItem(stockId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const weight = round3(num(formData, "weight"));
  const estPurity = round3(num(formData, "estPurity"));

  if (!isUuid(stockId)) return { error: "Piece not found." };
  if (weight <= 0) return { error: "Enter the melted weight." };
  if (estPurity <= 0 || estPurity > 100) return { error: "Estimated purity must be between 0 and 100." };

  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const piece = await moveStock(tx, stockId, "stock", "melted");
      await checkPiecesInStockOn(tx, [stockId], date);
      const [entry] = await tx.insert(langdiLedger).values({
        date,
        metal: piece.metal,
        direction: "in",
        weight,
        pieces: 1,
        estPurity,
        sourceTable: "melt",
        sourceId: stockId,
        desc: "Melted from stock",
      }).returning();
      await tx.update(itemStock).set({ langdiEntry: entry.id }).where(eq(itemStock.id, stockId));
      await logAudit(tx, user.id, { tableName: "langdi_ledger", recordId: entry.id, action: "insert", newValues: entry });
    });
  } catch (error) {
    return fail(error, "Could not record the melt.");
  }

  revalidateStock(stockId);
  return { success: "Piece melted into langdi." };
}

// Locks a return and works out what the supplier still owes for it.
async function returnPosition(tx: Tx, returnId: string) {
  const [ret] = await tx.select().from(supplierReturn).where(eq(supplierReturn.id, returnId)).for("update");
  if (!ret) throw new UserError("Return not found.");
  const [{ settled }] = await tx
    .select({ settled: sql<number>`coalesce(sum(${supplierReturnSettlement.amt}), 0)`.mapWith(Number) })
    .from(supplierReturnSettlement)
    .where(eq(supplierReturnSettlement.supplierReturn, returnId));
  return { ret, due: round2((ret.amt ?? 0) - settled) };
}

function revalidateReturn(stockId?: string) {
  if (stockId) revalidatePath(`/inventory/${stockId}`);
  revalidatePath("/purchases");
  revalidatePath("/metal");
  revalidatePath("/dashboard");
}

// The supplier gives fine bullion back for a returned piece, valued at the original bill's rate.
export async function settleSupplierReturnFine(returnId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const weight = round3(num(formData, "weight"));
  const given = text(formData, "standard");
  if (!isUuid(returnId)) return { error: "Return not found." };
  if (weight <= 0) return { error: "Enter the fine weight received." };
  if (!isBullionStandard(given)) return { error: "Choose the standard of the metal received." };

  let stockId: string | undefined;
  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const { ret, due } = await returnPosition(tx, returnId);
      stockId = ret.item;
      const [original] = ret.bill ? await tx.select().from(bill).where(eq(bill.id, ret.bill)) : [];
      if (!original?.rate) throw new UserError("The original bill has no rate, so metal cannot be valued against this return.");

      const standard: Standard = original.standard && isStandard(original.standard) ? original.standard : "995";
      let amt = round2(convertStandard(weight, given, standard) * original.rate);
      if (amt > due && amt - due <= original.rate * 0.001) amt = due;
      if (amt > due) throw new UserError("That is more than what the supplier still owes for this return.");

      const [row] = await tx.insert(supplierReturnSettlement).values({
        supplierReturn: returnId, date, mode: "fine", amt, fineWeight: weight, standard: given,
      }).returning();
      await recordMetal(tx, {
        metal: original.metal ?? "Gold", standard: given, direction: "in", weight,
        sourceTable: "supplier_return_settlement", sourceId: row.id, desc: "Fine received for a returned piece", date,
      });
      await logAudit(tx, user.id, { tableName: "supplier_return_settlement", recordId: row.id, action: "insert", newValues: row });
    });
  } catch (error) {
    return fail(error, "Could not record the settlement.");
  }

  revalidateReturn(stockId);
  return { success: "Fine settlement recorded." };
}

// Set what the supplier owes for a return against one of their unpaid bills. No cash or metal moves.
export async function creditSupplierReturn(returnId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const billId = text(formData, "bill");
  const amt = round2(num(formData, "amt"));
  if (!isUuid(returnId)) return { error: "Return not found." };
  if (!isUuid(billId)) return { error: "Choose the bill to credit." };
  if (amt <= 0) return { error: "Enter an amount above zero." };

  let stockId: string | undefined;
  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const { ret, due } = await returnPosition(tx, returnId);
      stockId = ret.item;
      if (amt > due) throw new UserError("That is more than what the supplier still owes for this return.");

      // Rupees on a bill go to its making and extra charges first; beyond them only once it has a rate.
      const { row: credited, position } = await lockBill(tx, billId);
      if (credited.supplier !== ret.supplier) throw new UserError("That bill is not this supplier's.");
      if (amt > position.rupeesDue + 0.005) {
        throw new UserError(position.ratePending
          ? `That bill has no rate fixed yet, so only ${inr(position.rupeesDue)} of making, labour and GST can be credited to it.`
          : `The credit is more than what is due on that bill (${inr(position.rupeesDue)}).`);
      }

      const [payment] = await tx.insert(billPayment).values({
        bill: billId, date, amt, mode: "return_credit",
      }).returning();
      await refreshBill(tx, billId);
      const [row] = await tx.insert(supplierReturnSettlement).values({
        supplierReturn: returnId, date, mode: "bill_credit", amt, billPayment: payment.id,
      }).returning();
      await logAudit(tx, user.id, { tableName: "supplier_return_settlement", recordId: row.id, action: "insert", newValues: row });
    });
  } catch (error) {
    return fail(error, "Could not record the credit.");
  }

  revalidateReturn(stockId);
  revalidatePath(`/purchases/${billId}`);
  return { success: "Credit applied to the bill." };
}
