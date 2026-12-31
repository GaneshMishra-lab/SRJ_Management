import "server-only";
import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { itemStock, itemType, supplierReturn, supplierReturnUse } from "@/db/schema/sales";
import { round2, round3 } from "@/lib/pricing";

type Reader = Pick<typeof db, "select">;

// A returned piece and what of it is still to come to the shop. `labour` is only what the supplier
// agreed to give back; `billedLabour` is what they had charged.
export type OpenReturn = {
  id: string;
  supplier: string;
  metal: string;
  date: string | null;
  piece: string;
  pieceName: string;
  netWeight: number;
  fine: number;
  fineLeft: number;
  billedLabour: number;
  labourUsed: number;
  labourBack: boolean;
};

// Returns taken by grams (not the older ones valued in rupees), oldest first. `exceptBill` leaves
// out what that bill has used, as when it is being corrected.
export async function supplierReturns(executor: Reader, o: { supplier?: string; exceptBill?: string } = {}): Promise<OpenReturn[]> {
  const used = o.exceptBill ? sql`and ${supplierReturnUse.bill} is distinct from ${o.exceptBill}` : sql``;
  const rows = await executor
    .select({
      ret: supplierReturn,
      metal: itemStock.metal,
      label: itemStock.label,
      typeName: itemType.name,
      usedFine: sql<number>`(select coalesce(sum(${supplierReturnUse.fine}), 0) from ${supplierReturnUse} where ${supplierReturnUse.supplierReturn} = ${supplierReturn.id} ${used})`.mapWith(Number),
      usedLabour: sql<number>`(select coalesce(sum(${supplierReturnUse.labour}), 0) from ${supplierReturnUse} where ${supplierReturnUse.supplierReturn} = ${supplierReturn.id} ${used})`.mapWith(Number),
    })
    .from(supplierReturn)
    .innerJoin(itemStock, eq(supplierReturn.item, itemStock.id))
    .leftJoin(itemType, eq(itemStock.itemType, itemType.id))
    .where(and(isNotNull(supplierReturn.netWeight), o.supplier ? eq(supplierReturn.supplier, o.supplier) : undefined))
    .orderBy(asc(supplierReturn.date), asc(supplierReturn.createdAt));
  return rows.map(({ ret, metal, label, typeName, usedFine, usedLabour }) => ({
    id: ret.id,
    supplier: ret.supplier,
    metal: metal ?? "Gold",
    date: ret.date,
    piece: ret.item,
    pieceName: `${typeName ?? "Piece"} #${label ?? "-"}`,
    netWeight: ret.netWeight ?? 0,
    fine: ret.fine ?? 0,
    fineLeft: round3((ret.fine ?? 0) - usedFine),
    billedLabour: ret.labour ?? 0,
    labourUsed: round2(usedLabour),
    labourBack: ret.labourBack,
  }));
}
