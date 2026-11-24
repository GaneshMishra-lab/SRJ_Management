import "server-only";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { miscCategory, miscItem } from "@/db/schema/entities";
import { miscTrade } from "@/db/schema/ledger";
import { itemSaleBill, itemSaleMisc } from "@/db/schema/sales";
import { round3 } from "@/lib/pricing";

// What is in hand of each misc item: bought, less sold on its own, less sold on sale bills that
// stand (a cancelled bill's items are back). Nothing is stored; it is worked out each time.
export async function miscBalances(executor: Pick<typeof db, "select"> = db, itemIds?: string[]) {
  const traded = executor
    .select({
      item: miscTrade.item,
      qty: sql<number>`sum(case when ${miscTrade.type} = 'purchase' then ${miscTrade.qty} when ${miscTrade.type} = 'sale' then -${miscTrade.qty} else 0 end)`.mapWith(Number),
    })
    .from(miscTrade)
    .where(itemIds ? inArray(miscTrade.item, itemIds) : undefined)
    .groupBy(miscTrade.item);
  const billed = executor
    .select({ item: itemSaleMisc.item, qty: sql<number>`sum(${itemSaleMisc.qty})`.mapWith(Number) })
    .from(itemSaleMisc)
    .innerJoin(itemSaleBill, eq(itemSaleMisc.bill, itemSaleBill.id))
    .where(and(isNull(itemSaleBill.cancelledAt), itemIds ? inArray(itemSaleMisc.item, itemIds) : undefined))
    .groupBy(itemSaleMisc.item);
  const items = executor
    .select({ id: miscItem.id, name: miscItem.name, unit: miscItem.unit, categoryName: miscCategory.name })
    .from(miscItem)
    .leftJoin(miscCategory, eq(miscItem.category, miscCategory.id))
    .where(itemIds ? inArray(miscItem.id, itemIds) : undefined)
    .orderBy(asc(miscItem.name));
  // One after another: inside a transaction they share one connection.
  const tradeRows = await traded;
  const billRows = await billed;
  const itemRows = await items;
  return itemRows.map((row) => ({
    ...row,
    inHand: round3((tradeRows.find((t) => t.item === row.id)?.qty ?? 0) - (billRows.find((b) => b.item === row.id)?.qty ?? 0)),
  }));
}
export type MiscBalance = Awaited<ReturnType<typeof miscBalances>>[number];
