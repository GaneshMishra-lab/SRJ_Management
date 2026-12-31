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
  supplierReturnUse,
} from "@/db/schema/sales";
import { metalLedger } from "@/db/schema/ledger";
import { getCurrentUser, logAudit } from "@/lib/dal";
import { huidOf, nextLabel } from "@/lib/entities";
import { entryDate, fail, FormState, isUuid, num, text, UserError } from "@/lib/form";
import { eraseCash, isCashMode, locationFor, recordCash } from "@/lib/ledger";
import { FINE_LEEWAY, MILLIGRAM, PAISA } from "@/lib/purchase-calc";
import { closeEmptyLot, looseBalances, looseOfPurchase, lotKey, lotTerms, recordLoose } from "@/lib/loose";
import { round2, round3 } from "@/lib/pricing";
import { setPieceWeight } from "@/lib/piece-weight";
import { grams, inr } from "@/lib/format";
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

// A piece sent back to its supplier, as when it is found defective. The original bill is left
// untouched: the supplier now owes the shop the piece's fine, weight × (melting + wastage) ÷ 100 in
// pure grams, and its making and extra charges if they agreed to give those back. Both are taken
// off a later bill of theirs (createPurchase). A piece that was in the shop before the books were
// opened has no purchase bill: who takes it back, at what melting and wastage, and any charges they
// give back are then entered on the form.
export async function returnToSupplier(stockId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const weight = round3(num(formData, "weight"));
  const labourBack = formData.get("labourBack") === "on";

  if (!isUuid(stockId)) return { error: "Piece not found." };
  if (weight <= 0) return { error: "Enter the weight the supplier is taking back." };

  let supplierId: string | undefined;
  let fine = 0;
  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const piece = await moveStock(tx, stockId, "stock", "returned_to_supplier");
      await checkPiecesInStockOn(tx, [stockId], date);
      if (!piece.item) throw new UserError("Only pieces bought from a supplier can be returned to one.");

      const [purchase] = await tx
        .select({ billId: bill.id, supplier: bill.supplier, line: itemPurchased })
        .from(itemPurchased)
        .leftJoin(bill, eq(itemPurchased.bill, bill.id))
        .where(eq(itemPurchased.id, piece.item));
      if (!purchase) throw new UserError("This piece has no purchase record.");
      const { line } = purchase;
      const opening = !line.bill;
      if (opening) {
        const chosen = text(formData, "supplier");
        const [found] = isUuid(chosen)
          ? await tx.select({ id: entity.id }).from(entity).where(and(eq(entity.id, chosen), eq(entity.type, "supplier")))
          : [];
        if (!found) throw new UserError("Choose the supplier who is taking the piece back.");
        supplierId = found.id;
      } else {
        if (!purchase.supplier) throw new UserError("The purchase bill for this piece has no supplier.");
        supplierId = purchase.supplier;
      }

      // A guard against a mistyped weight.
      const most = Math.max(line.grossWeight ?? 0, piece.grossWeight ?? 0);
      if (weight > most + 0.0005) throw new UserError(`The piece weighed at most ${grams(most)}.`);
      const melting = opening ? round3(num(formData, "melting")) : line.melting ?? 0;
      const wastage = opening ? round3(num(formData, "wastage")) : line.wastage ?? 0;
      const making = opening ? round2(num(formData, "making")) : line.making ?? 0;
      const extra = opening ? round2(num(formData, "extraCharges")) : line.extraCharges ?? 0;
      if (opening && (melting <= 0 || melting > 100 || wastage < 0 || melting + wastage > 100)) {
        throw new UserError("Enter the melting and wastage the supplier is taking it back at.");
      }
      if (making < 0 || extra < 0) throw new UserError("Making and extra charges cannot be below zero.");
      const labour = round2(making * weight + extra);
      fine = round3((weight * (melting + wastage)) / 100);
      if (fine <= 0) throw new UserError("There is no melting for this piece, so its fine cannot be worked out.");

      const [row] = await tx.insert(supplierReturn).values({
        date,
        supplier: supplierId,
        item: stockId,
        bill: purchase.billId,
        fine, netWeight: weight, melting, wastage,
        labour,
        // Charges typed for a piece with no bill are ones the supplier is giving back.
        labourBack: opening ? labour > 0 : labourBack,
      }).returning();
      await logAudit(tx, user.id, { tableName: "supplier_return", recordId: row.id, action: "insert", newValues: row });
    });
  } catch (error) {
    return fail(error, "Could not record the return.");
  }

  revalidateStock(stockId);
  revalidatePath("/purchases/new");
  if (supplierId) revalidatePath(`/parties/${supplierId}`);
  return { success: `Piece returned. ${grams(fine)} fine will come off the supplier's next bill.` };
}

// A return counted in grams, locked, with what the supplier still owes for it. Settled directly,
// without waiting for their next bill.
async function lockGramReturn(tx: Tx, returnId: string) {
  const [ret] = await tx.select().from(supplierReturn).where(eq(supplierReturn.id, returnId)).for("update");
  if (!ret || ret.netWeight == null) throw new UserError("Return not found.");
  const [used] = await tx
    .select({
      fine: sql<number>`coalesce(sum(${supplierReturnUse.fine}), 0)`.mapWith(Number),
      labour: sql<number>`coalesce(sum(${supplierReturnUse.labour}), 0)`.mapWith(Number),
    })
    .from(supplierReturnUse)
    .where(eq(supplierReturnUse.supplierReturn, returnId));
  const [piece] = await tx.select({ metal: itemStock.metal }).from(itemStock).where(eq(itemStock.id, ret.item));
  return {
    ret,
    metal: piece?.metal ?? "Gold",
    fineLeft: round3((ret.fine ?? 0) - used.fine),
    labourLeft: Math.max(0, round2((ret.labour ?? 0) - used.labour)),
  };
}

// Money for making and extra shows the supplier agreed to give them back.
async function labourAgreed(tx: Tx, returnId: string) {
  await tx.update(supplierReturn).set({ labourBack: true, updatedAt: new Date() }).where(eq(supplierReturn.id, returnId));
}

// The supplier hands fine metal back for a returned piece: it goes into the metal stock. Making and
// extra charges, if they give those too, come as money with it.
export async function settleReturnInMetal(returnId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const weight = round3(num(formData, "weight"));
  const given = text(formData, "standard");
  const labour = round2(num(formData, "labour"));
  const mode = text(formData, "mode");
  if (!isUuid(returnId)) return { error: "Return not found." };
  if (weight <= 0) return { error: "Enter the weight of metal handed back." };
  if (!isBullionStandard(given)) return { error: "Choose the standard of the metal received." };
  if (labour < 0) return { error: "Making and extra cannot be below zero." };
  if (labour > 0 && !isCashMode(mode)) return { error: "Choose how the making and extra were paid." };

  let stockId: string | undefined;
  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const { ret, metal, fineLeft, labourLeft } = await lockGramReturn(tx, returnId);
      stockId = ret.item;
      const pure = round3(convertStandard(weight, given, "100"));
      if (fineLeft <= MILLIGRAM) throw new UserError("No fine is left to come on this return.");
      // A bar cannot be cut to the milligram; anything more than that is not this return's.
      if (pure > fineLeft + FINE_LEEWAY) throw new UserError(`Only ${grams(fineLeft)} of fine is owed; ${grams(weight)} of ${given} is ${grams(pure)}.`);
      if (labour > labourLeft + PAISA) throw new UserError(`Only ${inr(labourLeft)} of making and extra is left on this return.`);

      const [row] = await tx.insert(supplierReturnUse).values({
        supplierReturn: returnId, date, mode: "metal", fine: Math.min(pure, fineLeft), labour,
        amt: labour || null, metalWeight: weight, standard: given,
      }).returning();
      await recordMetal(tx, {
        metal, standard: given, direction: "in", weight,
        sourceTable: "supplier_return_use", sourceId: row.id, desc: "Fine received for a returned piece", date,
      });
      if (labour > 0) {
        await labourAgreed(tx, returnId);
        await recordCash(tx, {
          direction: "in", amt: labour, location: locationFor(mode as "cash" | "online"),
          sourceTable: "supplier_return_use", sourceId: row.id, desc: "Supplier settled a returned piece", date,
        });
      }
      await logAudit(tx, user.id, { tableName: "supplier_return_use", recordId: row.id, action: "insert", newValues: row });
    });
  } catch (error) {
    return fail(error, "Could not record the settlement.");
  }

  revalidateReturn(stockId);
  return { success: "Fine received into stock." };
}

// The supplier pays money for a returned piece: for some or all of its fine, its making and extra
// charges, or both.
export async function settleReturnInMoney(returnId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const fine = round3(num(formData, "fine"));
  const forFine = round2(num(formData, "amt"));
  const labour = round2(num(formData, "labour"));
  const mode = text(formData, "mode");
  if (!isUuid(returnId)) return { error: "Return not found." };
  if (fine < 0 || forFine < 0 || labour < 0) return { error: "Nothing here can be below zero." };
  if ((fine > 0) !== (forFine > 0)) return { error: "Enter both the fine being paid for and the money for it, or neither." };
  if (fine <= 0 && labour <= 0) return { error: "Enter what the supplier paid for." };
  if (!isCashMode(mode)) return { error: "Choose how the supplier paid." };

  let stockId: string | undefined;
  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const { ret, fineLeft, labourLeft } = await lockGramReturn(tx, returnId);
      stockId = ret.item;
      if (fine > fineLeft + MILLIGRAM) throw new UserError(`Only ${grams(fineLeft)} of fine is left on this return.`);
      if (labour > labourLeft + PAISA) throw new UserError(`Only ${inr(labourLeft)} of making and extra is left on this return.`);

      const total = round2(forFine + labour);
      const [row] = await tx.insert(supplierReturnUse).values({ supplierReturn: returnId, date, mode, fine, labour, amt: total }).returning();
      if (labour > 0) await labourAgreed(tx, returnId);
      await recordCash(tx, {
        direction: "in", amt: total, location: locationFor(mode),
        sourceTable: "supplier_return_use", sourceId: row.id, desc: "Supplier settled a returned piece", date,
      });
      await logAudit(tx, user.id, { tableName: "supplier_return_use", recordId: row.id, action: "insert", newValues: row });
    });
  } catch (error) {
    return fail(error, "Could not record the settlement.");
  }

  revalidateReturn(stockId);
  return { success: "Money recorded." };
}

// A direct settlement entered by mistake: its cash and metal entries go with it. Owner only, as it
// can change an earlier day's books. What came off a bill is undone by correcting that bill.
export async function removeReturnSettlement(useId: string): Promise<FormState> {
  const user = await getCurrentUser();
  if (user.role !== "owner") return { error: "Only the owner can remove a settlement." };
  if (!isUuid(useId)) return { error: "Settlement not found." };

  let stockId: string | undefined;
  try {
    await db.transaction(async (tx) => {
      const [row] = await tx.select().from(supplierReturnUse).where(eq(supplierReturnUse.id, useId)).for("update");
      if (!row || row.bill) throw new UserError("Settlement not found.");
      const [ret] = await tx.select({ item: supplierReturn.item }).from(supplierReturn).where(eq(supplierReturn.id, row.supplierReturn));
      stockId = ret?.item;
      await eraseCash(tx, "supplier_return_use", useId);
      await tx.delete(metalLedger).where(and(eq(metalLedger.sourceTable, "supplier_return_use"), eq(metalLedger.sourceId, useId)));
      await tx.delete(supplierReturnUse).where(eq(supplierReturnUse.id, useId));
      await logAudit(tx, user.id, { tableName: "supplier_return_use", recordId: useId, action: "delete", oldValues: row });
    });
  } catch (error) {
    return fail(error, "Could not remove the settlement.");
  }

  revalidateReturn(stockId);
  return { success: "Settlement removed." };
}

// A return recorded by mistake: the piece goes back into stock under its label. Owner only, and only
// while nothing has been settled against it.
export async function undoSupplierReturn(returnId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  if (user.role !== "owner") return { error: "Only the owner can undo a return." };
  if (!isUuid(returnId)) return { error: "Return not found." };
  const reason = text(formData, "reason");
  if (!reason) return { error: "Write why the return is being undone." };

  let stockId: string | undefined;
  try {
    await db.transaction(async (tx) => {
      const [ret] = await tx.select().from(supplierReturn).where(eq(supplierReturn.id, returnId)).for("update");
      if (!ret) throw new UserError("Return not found.");
      stockId = ret.item;
      const uses = await tx.select({ bill: supplierReturnUse.bill }).from(supplierReturnUse).where(eq(supplierReturnUse.supplierReturn, returnId));
      if (uses.some((use) => use.bill)) throw new UserError("This return has been taken off a purchase bill. Edit that bill and untick it first.");
      const settled = await tx.select({ id: supplierReturnSettlement.id }).from(supplierReturnSettlement).where(eq(supplierReturnSettlement.supplierReturn, returnId));
      if (uses.length || settled.length) throw new UserError("Something has been settled against this return, so it cannot be undone until that is removed.");

      await moveStock(tx, ret.item, "returned_to_supplier", "stock");
      await tx.delete(supplierReturn).where(eq(supplierReturn.id, returnId));
      await logAudit(tx, user.id, { tableName: "supplier_return", recordId: returnId, action: "delete", oldValues: ret, newValues: { undone: reason } });
    });
  } catch (error) {
    return fail(error, "Could not undo the return.");
  }

  revalidateReturn(stockId);
  revalidatePath("/inventory");
  revalidatePath("/purchases/new");
  revalidatePath("/parties/[id]", "page");
  return { success: "Return undone. The piece is back in stock." };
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
  revalidatePath("/ledgers");
  revalidatePath("/daybook");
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
