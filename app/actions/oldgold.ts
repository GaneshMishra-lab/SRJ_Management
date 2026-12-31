"use server";

import { and, eq, inArray, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "@/db";
import { cashLedger } from "@/db/schema/ledger";
import { itemStock, langdiLedger, oldItem, oldItemPayment, oldMetalOut } from "@/db/schema/sales";
import { getCurrentUser, logAudit, requireOwner } from "@/lib/dal";
import { huidOf, nextLabel, resolveEntity, Tx } from "@/lib/entities";
import { entryDate, fail, FormState, isUuid, num, text, UserError } from "@/lib/form";
import { isCashMode, locationFor, recordCash } from "@/lib/ledger";
import { assertOldMetalLeft, isOldMetal, lockOldMetal, meltedSince, oldMetalPools } from "@/lib/old-metal";
import { round2, round3 } from "@/lib/pricing";

function revalidateOldGold(id?: string) {
  revalidatePath("/old-gold");
  if (id) revalidatePath(`/old-gold/${id}`);
  revalidatePath("/metal");
  revalidatePath("/inventory");
  revalidatePath("/ledgers");
  revalidatePath("/daybook");
  revalidatePath("/dashboard");
}

async function payOut(tx: Tx, userId: number, oldItemId: string, amt: number, mode: "cash" | "online", date: string) {
  const [payment] = await tx.insert(oldItemPayment).values({
    oldItem: oldItemId, date, amt, mode,
  }).returning();
  await recordCash(tx, {
    direction: "out", amt, location: locationFor(mode),
    sourceTable: "old_item_payment", sourceId: payment.id, desc: "Paid to customer for old metal", date,
  });
  await logAudit(tx, userId, { tableName: "old_item_payment", recordId: payment.id, action: "insert", newValues: payment });
}

// Buy old metal outright from a customer.
export async function buyOldItem(_prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const metal = text(formData, "metal");
  const weight = round3(num(formData, "weight"));
  const melting = round3(num(formData, "melting"));
  const amt = round2(num(formData, "amt"));
  const paid = round2(num(formData, "paid"));
  const mode = text(formData, "mode");

  if (!isOldMetal(metal)) return { error: "Choose Gold, Silver or Phuli." };
  if (weight <= 0) return { error: "Enter the weight." };
  if (melting <= 0 || melting > 100) return { error: "Melting must be between 0 and 100." };
  if (amt <= 0) return { error: "Enter the agreed value." };
  if (paid < 0 || paid > amt) return { error: "Amount paid now cannot be more than the value." };
  if (paid > 0 && !isCashMode(mode)) return { error: "Choose cash or online." };

  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const customer = await resolveEntity(tx, user.id, formData, "customer");
      const [row] = await tx.insert(oldItem).values({
        customer, date, weight, metal, melting, amt, paidAmt: paid, status: "vault",
      }).returning();
      await logAudit(tx, user.id, { tableName: "old_item", recordId: row.id, action: "insert", newValues: row });
      if (paid > 0 && isCashMode(mode)) await payOut(tx, user.id, row.id, paid, mode, date);
    });
  } catch (error) {
    return fail(error, "Could not record the old metal.");
  }

  revalidateOldGold();
  // Entered from the day book's popup, the purchase is saved and the book stays open.
  if (text(formData, "from") === "daybook") return { success: "Old metal recorded." };
  redirect("/old-gold");
}

export async function payOldItem(id: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const amt = round2(num(formData, "amt"));
  const mode = text(formData, "mode");
  if (!isUuid(id)) return { error: "Old item not found." };
  if (amt <= 0) return { error: "Enter an amount above zero." };
  if (!isCashMode(mode)) return { error: "Choose cash or online." };

  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const [updated] = await tx.update(oldItem)
        .set({ paidAmt: sql`coalesce(${oldItem.paidAmt}, 0) + ${amt}`, updatedAt: new Date() })
        .where(and(eq(oldItem.id, id), sql`coalesce(${oldItem.paidAmt}, 0) + ${amt} <= coalesce(${oldItem.amt}, 0)`))
        .returning();
      if (!updated) throw new UserError("That is more than what the customer is still owed.");
      await payOut(tx, user.id, id, amt, mode, date);
    });
  } catch (error) {
    return fail(error, "Could not record the payment.");
  }

  revalidateOldGold(id);
  return { success: "Payment recorded." };
}

// Old metal is melted by weight: whose it was does not matter. What is put in leaves the old metal;
// what comes out (less, as some sticks to the crucible or burns off) is the langdi. With "everything"
// ticked, whatever the books still show over what was put in is written off.
export async function meltOldMetal(_prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const metal = text(formData, "metal");
  const weight = round3(num(formData, "weight"));
  const langdi = round3(num(formData, "langdi"));
  const estPurity = round3(num(formData, "estPurity"));
  const everything = text(formData, "everything") === "on";
  if (!isOldMetal(metal)) return { error: "Choose Gold, Silver or Phuli." };
  if (weight <= 0) return { error: "Enter the weight put in to melt." };
  if (langdi <= 0) return { error: "Enter what the langdi weighs." };
  if (estPurity <= 0 || estPurity > 100) return { error: "Estimated purity must be between 0 and 100." };

  let message = "";
  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      await lockOldMetal(tx);
      const book = (await oldMetalPools(tx))(metal).weight;
      if (!everything && weight > book) throw new UserError(`The books show only ${book} g. If the scale really shows more, tick "This was everything".`);
      const short = everything ? round3(book - weight) : 0;
      // Phuli is low-purity gold: it joins the gold langdi, just at a lower purity.
      const [entry] = await tx.insert(langdiLedger).values({
        date, metal: metal === "Silver" ? "Silver" : "Gold", direction: "in", weight: langdi, estPurity,
        sourceTable: "melt", desc: `Melted old ${metal.toLowerCase()} (${weight} g put in)`,
      }).returning();
      const [out] = await tx.insert(oldMetalOut).values({ date, metal, book, melted: weight, short, langdiEntry: entry.id, createdBy: user.id }).returning();
      await logAudit(tx, user.id, { tableName: "old_metal_out", recordId: out.id, action: "insert", newValues: { ...out, langdi } });
      const loss = round3(weight - langdi);
      message = `Melted into ${langdi} g of langdi${loss > 0 ? `, ${loss} g lost in melting` : ""}. ${round3(book - weight - short)} g left.${short === 0 ? "" : ` The scale showed ${Math.abs(short)} g ${short > 0 ? "less" : "more"} than the books.`}`;
    });
  } catch (error) {
    return fail(error, "Could not record the melt.");
  }

  revalidateOldGold();
  return { success: message };
}

// The metal weighed without melting it: the books are set to the scale and the difference is kept.
export async function weighOldMetal(_prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const metal = text(formData, "metal");
  const weight = round3(num(formData, "weight"));
  if (!isOldMetal(metal)) return { error: "Choose Gold, Silver or Phuli." };
  if (text(formData, "weight") === "" || weight < 0) return { error: "Enter what the scale shows." };
  const reason = text(formData, "reason");
  if (reason !== "check" && reason !== "cleaning") return { error: "Choose why it is being weighed." };
  const cleaning = reason === "cleaning";

  let short = 0;
  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      await lockOldMetal(tx);
      const book = (await oldMetalPools(tx))(metal).weight;
      short = round3(book - weight);
      if (cleaning && short <= 0) throw new UserError(`Removing stones or meenakari takes weight off, but the books show only ${book} g. Save it as a weight check.`);
      const [out] = await tx.insert(oldMetalOut).values({ date, metal, book, melted: 0, short, reason, createdBy: user.id }).returning();
      await logAudit(tx, user.id, { tableName: "old_metal_out", recordId: out.id, action: "insert", newValues: out });
    });
  } catch (error) {
    return fail(error, "Could not save the weighing.");
  }

  revalidateOldGold();
  if (cleaning) return { success: `Saved: ${short} g taken off as stones / meenakari.` };
  return { success: short === 0 ? "Weighed: it matches the books." : `Saved: ${Math.abs(short)} g ${short > 0 ? "short" : "over"}.` };
}

// An item taken out of the old metal to be worked on: its weight leaves the total.
async function takeForRefurbishing(tx: Tx, id: string, date: string) {
  const [row] = await tx.update(oldItem)
    .set({ status: "refurbished", processedDate: date, updatedAt: new Date() })
    .where(and(eq(oldItem.id, id), eq(oldItem.status, "vault")))
    .returning();
  if (!row) throw new UserError("This item has already been processed. Reload the page.");
  await lockOldMetal(tx);
  if (await meltedSince(tx, row.metal ?? "", row.date)) {
    throw new UserError("Old metal has been melted since this item was bought, so it can no longer be refurbished.");
  }
  await assertOldMetalLeft(tx);
}

// A refurbished old item becomes a stock piece, described in full at this point.
export async function refurbishOldItem(id: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const itemTypeId = text(formData, "itemType");
  const grossWeight = round3(num(formData, "grossWeight"));
  const netWeight = round3(num(formData, "netWeight")) || grossWeight;
  const melting = round3(num(formData, "melting"));

  if (!isUuid(id)) return { error: "Old item not found." };
  if (!isUuid(itemTypeId)) return { error: "Choose an item type." };
  if (grossWeight <= 0 || netWeight > grossWeight) return { error: "Enter the gross weight; net weight cannot be more than gross." };
  if (melting <= 0 || melting > 100) return { error: "Melting must be between 0 and 100." };

  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      await takeForRefurbishing(tx, id, date);
      const huid = await huidOf(tx, formData);
      const { label, metal } = await nextLabel(tx, itemTypeId);
      const [piece] = await tx.insert(itemStock).values({
        date,
        itemType: itemTypeId, metal, grossWeight, netWeight, melting,
        huid, label, status: "stock", oldItemSource: id,
      }).returning();
      await logAudit(tx, user.id, { tableName: "item_stock", recordId: piece.id, action: "insert", newValues: piece });
    });
  } catch (error) {
    return fail(error, "Could not add the item to stock.");
  }

  revalidateOldGold(id);
  return { success: "Added to stock." };
}

// An old metal purchase entered by mistake is taken off the books entirely. Owner only. Only a
// purchase made on its own and still in the vault: one taken in on a sale bill, an order or a
// defaulted pledge belongs to that record, and a melted or refurbished one has moved on. Money paid
// for it comes out of the cash book with it, on whatever day it was paid.
export async function deleteOldItem(id: string): Promise<FormState> {
  const owner = await requireOwner();
  if (!isUuid(id)) return { error: "Old item not found." };

  try {
    await db.transaction(async (tx) => {
      const [row] = await tx.select().from(oldItem).where(eq(oldItem.id, id)).for("update");
      if (!row) throw new UserError("Old item not found.");
      if (row.saleBill || row.order || row.goldLoan) throw new UserError("This came in on a sale bill, an order or a gold loan, so it is changed there, not deleted here.");
      if (row.status !== "vault" || row.langdiEntry) throw new UserError("Only an item still in the vault can be deleted.");

      const payments = await tx.select().from(oldItemPayment).where(eq(oldItemPayment.oldItem, id));
      if (payments.length > 0) {
        const ids = payments.map((payment) => payment.id);
        await tx.delete(cashLedger).where(and(eq(cashLedger.sourceTable, "old_item_payment"), inArray(cashLedger.sourceId, ids)));
        await tx.delete(oldItemPayment).where(inArray(oldItemPayment.id, ids));
      }
      await tx.delete(oldItem).where(eq(oldItem.id, id));
      await assertOldMetalLeft(tx);
      await logAudit(tx, owner.id, { tableName: "old_item", recordId: id, action: "delete", oldValues: { ...row, payments } });
    });
  } catch (error) {
    return fail(error, "Could not delete the old metal.");
  }

  revalidateOldGold(id);
  redirect("/old-gold");
}
