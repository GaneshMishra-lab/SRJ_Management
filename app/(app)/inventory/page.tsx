import { db } from "@/db";
import { miscBalances } from "@/lib/misc-stock";
import { itemPurchased, itemStock, itemType, looseStockLedger } from "@/db/schema/sales";
import { and, count, desc, eq, isNull } from "drizzle-orm";
import { looseBalances, looseFromPurchase } from "@/lib/loose";
import { oldLabelsByPiece } from "@/lib/piece-label";
import { InventoryManager } from "@/components/InventoryManager";
import { getCurrentUser } from "@/lib/dal";

export default async function InventoryPage() {
  await getCurrentUser();

  // Fetch item types
  const itemTypes = await db.select().from(itemType);

  // Every labelled piece: the search finds sold ones too, the lists by type show only what is in the shop.
  const rawInventory = await db
    .select({
      id: itemStock.id,
      date: itemStock.date,
      status: itemStock.status,
      label: itemStock.label,
      itemTypeId: itemStock.itemType,
      typeName: itemType.name,
      metal: itemStock.metal,
      weight: itemStock.netWeight,
      grossWeight: itemStock.grossWeight,
      huid: itemStock.huid,
      purchaseId: itemStock.item,
    })
    .from(itemStock)
    .leftJoin(itemType, eq(itemStock.itemType, itemType.id))
    .orderBy(desc(itemStock.createdAt));

  const oldLabels = await oldLabelsByPiece();

  // Transform data for the UI
  const inventory = rawInventory.map(({ purchaseId, weight, ...item }) => ({
    ...item,
    netWeight: weight,
    oldLabels: oldLabels.get(item.id),
    isNew: !!purchaseId, // otherwise a refurbished old item
  }));

  // Purchased items still waiting to be labelled into stock
  const [{ toLabel }] = await db
    .select({ toLabel: count() })
    .from(itemPurchased)
    .leftJoin(itemStock, eq(itemStock.item, itemPurchased.id))
    .leftJoin(looseStockLedger, looseFromPurchase)
    .where(and(isNull(itemStock.id), isNull(looseStockLedger.id)));

  // Loose metal (mani) on hand, by type and melting.
  const loose = await looseBalances();

  // Miscellaneous items in hand: bought, less sold on their own and on sale bills.
  const misc = await miscBalances();

  return (
    <InventoryManager itemTypes={itemTypes} inventory={inventory} loose={loose} misc={misc} toLabel={toLabel} />
  );
}
