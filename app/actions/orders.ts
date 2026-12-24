"use server";

import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "@/db";
import { itemOrder, itemOrderPayment, itemPurchased, itemStock, oldItem } from "@/db/schema/sales";
import { getCurrentUser, logAudit } from "@/lib/dal";
import { resolveEntity } from "@/lib/entities";
import { entryDate, fail, FormState, isUuid, num, text, UserError } from "@/lib/form";
import { isCashMode, locationFor, recordCash } from "@/lib/ledger";
import { round2, round3 } from "@/lib/pricing";

const STEPS = ["order taken", "being made", "at shop"];

function revalidateOrders(id?: string) {
  revalidatePath("/orders");
  if (id) revalidatePath(`/orders/${id}`);
  revalidatePath("/ledgers");
  revalidatePath("/daybook");
  revalidatePath("/dashboard");
}

export async function createOrder(_prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const name = text(formData, "name");
  const metal = text(formData, "metal");
  const weight = round3(num(formData, "weight"));
  const melting = round3(num(formData, "melting"));
  const amt = round2(num(formData, "amt"));
  const bookedRate = round2(num(formData, "bookedRate"));
  const advance = round2(num(formData, "advance"));
  const mode = text(formData, "mode");

  if (!name) return { error: "Describe what is being ordered." };
  if (metal !== "Gold" && metal !== "Silver") return { error: "Choose the metal." };
  if (melting < 0 || melting > 100) return { error: "Melting must be between 0 and 100." };
  if (advance < 0) return { error: "Advance cannot be negative." };
  if (advance > 0 && !isCashMode(mode)) return { error: "Choose cash or online for the advance." };

  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const customer = await resolveEntity(tx, user.id, formData, "customer");
      const [order] = await tx.insert(itemOrder).values({
        customer, date, name, metal,
        weight: weight || null, melting: melting || null, status: "order taken",
        rateBooked: bookedRate > 0, bookedRate: bookedRate || null,
        amt: amt || null, amtPaid: advance,
      }).returning();
      await logAudit(tx, user.id, { tableName: "item_order", recordId: order.id, action: "insert", newValues: order });

      if (advance > 0 && isCashMode(mode)) {
        const [payment] = await tx.insert(itemOrderPayment).values({
          order: order.id, date, amt: advance, mode,
        }).returning();
        await recordCash(tx, {
          direction: "in", amt: advance, location: locationFor(mode),
          sourceTable: "item_order_payment", sourceId: payment.id, desc: `Advance on order: ${name}`, date,
        });
      }
    });
  } catch (error) {
    return fail(error, "Could not save the order.");
  }

  revalidateOrders();
  // Entered from the day book's popup, the order is saved and the book stays open.
  if (text(formData, "from") === "daybook") return { success: "Order saved." };
  redirect("/orders");
}

// Orders move forward one step at a time; "dispatched" is set by the sale that delivers it.
export async function advanceOrder(id: string): Promise<FormState> {
  const user = await getCurrentUser();
  if (!isUuid(id)) return { error: "Order not found." };

  try {
    const [order] = await db.select().from(itemOrder).where(eq(itemOrder.id, id));
    const next = STEPS[STEPS.indexOf(order?.status ?? "") + 1];
    if (!order || !next) throw new UserError("This order cannot be moved further from here.");
    const [updated] = await db.update(itemOrder)
      .set({ status: next, updatedAt: new Date() })
      .where(and(eq(itemOrder.id, id), eq(itemOrder.status, order.status!)))
      .returning();
    if (updated) {
      await logAudit(db, user.id, { tableName: "item_order", recordId: id, action: "update", oldValues: { status: order.status }, newValues: { status: next } });
    }
  } catch (error) {
    return fail(error, "Could not update the order.");
  }

  revalidateOrders(id);
  return { success: "Order updated." };
}

export async function addOrderPayment(id: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const amt = round2(num(formData, "amt"));
  const mode = text(formData, "mode");
  if (!isUuid(id)) return { error: "Order not found." };
  if (amt <= 0) return { error: "Enter an amount above zero." };
  if (!isCashMode(mode)) return { error: "Choose cash or online." };

  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const [order] = await tx.update(itemOrder)
        .set({ amtPaid: sql`coalesce(${itemOrder.amtPaid}, 0) + ${amt}`, updatedAt: new Date() })
        .where(and(eq(itemOrder.id, id), ne(itemOrder.status, "dispatched")))
        .returning();
      if (!order) throw new UserError("This order is already delivered.");

      const [payment] = await tx.insert(itemOrderPayment).values({
        order: id, date, amt, mode,
      }).returning();
      await recordCash(tx, {
        direction: "in", amt, location: locationFor(mode),
        sourceTable: "item_order_payment", sourceId: payment.id, desc: `Advance on order: ${order.name ?? ""}`, date,
      });
      await logAudit(tx, user.id, { tableName: "item_order_payment", recordId: payment.id, action: "insert", newValues: payment });
    });
  } catch (error) {
    return fail(error, "Could not record the advance.");
  }

  revalidateOrders(id);
  return { success: "Advance recorded." };
}

// Old metal handed over against an order counts as advance; no cash moves.
export async function addOrderOldGold(id: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const metal = text(formData, "metal");
  const weight = round3(num(formData, "weight"));
  const melting = round3(num(formData, "melting"));
  const amt = round2(num(formData, "amt"));
  if (!isUuid(id)) return { error: "Order not found." };
  if (!["Gold", "Silver", "Phuli"].includes(metal)) return { error: "Choose Gold, Silver or Phuli." };
  if (weight <= 0 || amt <= 0) return { error: "Enter the weight and the agreed value." };
  if (melting <= 0 || melting > 100) return { error: "Melting must be between 0 and 100." };

  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const [order] = await tx.update(itemOrder)
        .set({ amtPaid: sql`coalesce(${itemOrder.amtPaid}, 0) + ${amt}`, updatedAt: new Date() })
        .where(and(eq(itemOrder.id, id), ne(itemOrder.status, "dispatched")))
        .returning();
      if (!order) throw new UserError("This order is already delivered.");

      const [old] = await tx.insert(oldItem).values({
        customer: order.customer, date, weight, metal, melting,
        amt, paidAmt: amt, order: id, status: "vault",
      }).returning();
      await tx.insert(itemOrderPayment).values({ order: id, date, amt, mode: "old_item" });
      await logAudit(tx, user.id, { tableName: "old_item", recordId: old.id, action: "insert", newValues: old });
    });
  } catch (error) {
    return fail(error, "Could not record the old metal.");
  }

  revalidateOrders(id);
  revalidatePath("/old-gold");
  return { success: "Old metal added as advance." };
}

// The piece made for an order was bought without picking the order, and is already in stock: it is
// attached to the order here. No money, weight or earlier day changes, so staff may do it.
export async function attachPiece(id: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  const stockId = text(formData, "stockId");
  if (!isUuid(id)) return { error: "Order not found." };
  if (!isUuid(stockId)) return { error: "Choose the piece." };

  try {
    await db.transaction(async (tx) => {
      // Locks the order, so it cannot be delivered while the piece is being attached.
      const [order] = await tx.select().from(itemOrder).where(eq(itemOrder.id, id)).for("update");
      if (!order || order.status === "dispatched") throw new UserError("This order is already delivered.");
      const [piece] = await tx.select().from(itemStock).where(eq(itemStock.id, stockId));
      if (!piece?.item || !["stock", "on_approval"].includes(piece.status ?? "")) throw new UserError("That piece is no longer in stock.");
      if (piece.metal !== order.metal) throw new UserError(`This order is for ${order.metal?.toLowerCase()}.`);
      const [purchased] = await tx.select().from(itemPurchased).where(eq(itemPurchased.id, piece.item)).for("update");
      if (!purchased || purchased.order) throw new UserError("That piece is already for an order.");

      await tx.update(itemPurchased).set({ order: id, updatedAt: new Date() }).where(eq(itemPurchased.id, purchased.id));
      await tx.update(itemOrder)
        .set({ status: "at shop", updatedAt: new Date() })
        .where(and(eq(itemOrder.id, id), inArray(itemOrder.status, ["order taken", "being made"])));
      await logAudit(tx, user.id, { tableName: "item_purchased", recordId: purchased.id, action: "update", oldValues: { order: null }, newValues: { order: id } });
    });
  } catch (error) {
    return fail(error, "Could not attach the piece.");
  }

  revalidateOrders(id);
  revalidatePath("/purchases/[id]", "page");
  return { success: "Piece attached to the order." };
}

// Takes a piece off an undelivered order again, when the wrong one was attached.
export async function detachPiece(id: string, stockId: string): Promise<FormState> {
  const user = await getCurrentUser();
  if (!isUuid(id) || !isUuid(stockId)) return { error: "Piece not found." };

  try {
    await db.transaction(async (tx) => {
      const [order] = await tx.select().from(itemOrder).where(eq(itemOrder.id, id)).for("update");
      if (!order || order.status === "dispatched") throw new UserError("This order is already delivered.");
      const [piece] = await tx.select({ item: itemStock.item }).from(itemStock).where(eq(itemStock.id, stockId));
      const [purchased] = piece?.item
        ? await tx.update(itemPurchased).set({ order: null, updatedAt: new Date() })
          .where(and(eq(itemPurchased.id, piece.item), eq(itemPurchased.order, id))).returning()
        : [];
      if (!purchased) throw new UserError("That piece is not on this order.");

      // With no other piece arrived, the order is waiting for the maker again.
      const [still] = await tx.select({ id: itemPurchased.id }).from(itemPurchased).where(eq(itemPurchased.order, id));
      if (!still) {
        await tx.update(itemOrder)
          .set({ status: "being made", updatedAt: new Date() })
          .where(and(eq(itemOrder.id, id), eq(itemOrder.status, "at shop")));
      }
      await logAudit(tx, user.id, { tableName: "item_purchased", recordId: purchased.id, action: "update", oldValues: { order: id }, newValues: { order: null } });
    });
  } catch (error) {
    return fail(error, "Could not take the piece off the order.");
  }

  revalidateOrders(id);
  revalidatePath("/purchases/[id]", "page");
  return { success: "Piece taken off the order." };
}
