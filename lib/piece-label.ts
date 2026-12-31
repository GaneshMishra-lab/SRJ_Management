import "server-only";
import { and, asc, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { itemLabelChange, itemSale, itemStock } from "@/db/schema/sales";
import { logAudit } from "@/lib/dal";
import { nextLabel, type Tx } from "@/lib/entities";
import { UserError } from "@/lib/form";

// A piece a customer brings back goes into stock under the next label of its type. It stays the
// same stock record, so its purchase, cost and history go with it. The lines it was already sold on
// keep the label they were sold under (item_sale.sold_label).

// `label` puts back the one a return gave before, when its bill is written again.
export async function relabelPiece(
  tx: Tx,
  userId: number,
  args: { stockId: string; date: string; againstBill: string; label?: number },
) {
  const { stockId, date, againstBill } = args;
  const [piece] = await tx.select().from(itemStock).where(eq(itemStock.id, stockId)).for("update");
  if (!piece) throw new UserError("Piece not found.");
  if (!piece.itemType || piece.label == null) return;
  const oldLabel = piece.label;
  const newLabel = args.label ?? (await nextLabel(tx, piece.itemType)).label;

  await tx.update(itemSale).set({ soldLabel: oldLabel }).where(and(eq(itemSale.item, stockId), isNull(itemSale.soldLabel)));
  await tx.update(itemStock).set({ label: newLabel, updatedAt: new Date() }).where(eq(itemStock.id, stockId));
  await tx.insert(itemLabelChange).values({ date, item: stockId, againstBill, oldLabel, newLabel });
  await logAudit(tx, userId, {
    tableName: "item_stock", recordId: stockId, action: "update",
    oldValues: { label: oldLabel },
    newValues: { label: newLabel, reason: "Returned by the customer" },
  });
}

// Gives the pieces returned on bill `billId` their earlier labels back.
export async function undoReturnLabels(tx: Tx, billId: string) {
  const changes = await tx.select().from(itemLabelChange).where(eq(itemLabelChange.againstBill, billId));
  for (const change of changes) {
    const [piece] = await tx.select({ label: itemStock.label }).from(itemStock).where(eq(itemStock.id, change.item)).for("update");
    if (piece?.label !== change.newLabel) {
      throw new UserError("A piece returned on this bill has since been sold and returned again under another label, so this return cannot be changed.");
    }
    await tx.update(itemStock).set({ label: change.oldLabel, updatedAt: new Date() }).where(eq(itemStock.id, change.item));
    await tx.update(itemSale).set({ soldLabel: null }).where(and(eq(itemSale.item, change.item), eq(itemSale.soldLabel, change.oldLabel)));
    await tx.delete(itemLabelChange).where(eq(itemLabelChange.id, change.id));
  }
  return changes;
}

// The labels each relabelled piece had before, so that a search for one still finds it.
export async function oldLabelsByPiece() {
  const rows = await db.select({ item: itemLabelChange.item, oldLabel: itemLabelChange.oldLabel })
    .from(itemLabelChange).orderBy(asc(itemLabelChange.createdAt));
  const labels = new Map<string, number[]>();
  for (const row of rows) labels.set(row.item, [...(labels.get(row.item) ?? []), row.oldLabel]);
  return labels;
}
