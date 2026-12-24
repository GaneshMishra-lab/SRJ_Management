import "server-only";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { itemSale, itemStock, itemWeightChange } from "@/db/schema/sales";
import { logAudit } from "@/lib/dal";
import type { Tx } from "@/lib/entities";
import { UserError } from "@/lib/form";
import { round3 } from "@/lib/pricing";

// Puts a piece in stock at the weight it has now, under the same label. Bills it was already sold on
// keep the weight they were made on. Returns false when the weight is no different.
export async function setPieceWeight(
  tx: Tx,
  userId: number,
  args: { stockId: string; weight: number; date: string; againstBill?: string; reason?: string },
) {
  const { stockId, date, againstBill, reason } = args;
  const [piece] = await tx.select().from(itemStock).where(eq(itemStock.id, stockId)).for("update");
  if (!piece) throw new UserError("Piece not found.");
  if (piece.status !== "stock") throw new UserError("Only a piece in the shop can be given a new weight. Reload the page.");
  const newNet = round3(args.weight);
  if (!(newNet > 0)) throw new UserError("Enter a weight above zero.");
  const oldNet = piece.netWeight ?? piece.grossWeight ?? 0;
  if (Math.abs(newNet - oldNet) <= 0.0005) return false;
  // Whatever is not metal in the gross weight is still there.
  const newGross = round3(newNet + Math.max(0, (piece.grossWeight ?? oldNet) - oldNet));

  await tx.update(itemSale).set({ tagWeight: oldNet }).where(and(eq(itemSale.item, stockId), isNull(itemSale.tagWeight)));
  await tx.update(itemStock).set({ grossWeight: newGross, netWeight: newNet, updatedAt: new Date() }).where(eq(itemStock.id, stockId));
  await tx.insert(itemWeightChange).values({
    date, item: stockId, againstBill, oldGross: piece.grossWeight, oldNet: piece.netWeight, newGross, newNet, reason,
  });
  await logAudit(tx, userId, {
    tableName: "item_stock", recordId: stockId, action: "update",
    oldValues: { grossWeight: piece.grossWeight, netWeight: piece.netWeight },
    newValues: { grossWeight: newGross, netWeight: newNet, reason: reason ?? "Weighed again on return" },
  });
  return true;
}

// Takes back the weights that bill `billId` gave the pieces returned on it. A correction the owner
// made since goes too: the edit form starts from the piece's weight now, so the bill written again
// carries it.
export async function undoReturnWeights(tx: Tx, billId: string) {
  const changes = await tx.select().from(itemWeightChange).where(eq(itemWeightChange.againstBill, billId));
  for (const change of changes) {
    // In the database, as a time read back loses its microseconds.
    const later = and(
      eq(itemWeightChange.item, change.item),
      gt(itemWeightChange.createdAt, sql`(select created_at from item_weight_change where id = ${change.id})`),
    );
    const since = await tx.select({ againstBill: itemWeightChange.againstBill }).from(itemWeightChange).where(later);
    if (since.some((row) => row.againstBill)) {
      throw new UserError("A piece returned on this bill has since been sold and returned again at another weight, so this return cannot be changed.");
    }
    await tx.delete(itemWeightChange).where(later);
    await tx.delete(itemWeightChange).where(eq(itemWeightChange.id, change.id));
    await tx.update(itemStock).set({ grossWeight: change.oldGross, netWeight: change.oldNet, updatedAt: new Date() }).where(eq(itemStock.id, change.item));
  }
}
