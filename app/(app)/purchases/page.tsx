import { db } from "@/db";
import { bill } from "@/db/schema/sales";
import { entity } from "@/db/schema/entities";
import { eq, desc, sql } from "drizzle-orm";
import { PurchasesList } from "@/components/PurchasesList";
import { getCurrentUser } from "@/lib/dal";
import { dueStatus } from "@/lib/due";
import { dateOnly } from "@/lib/format";
import { billPosition, dueText } from "@/lib/purchase-calc";

export default async function PurchasesPage() {
  await getCurrentUser();

  const purchases = await db
    .select({
      id: bill.id,
      date: bill.date,
      metal: bill.metal,
      billAmt: bill.billAmt,
      paidAmt: bill.paidAmt,
      rate: bill.rate,
      fine: bill.fine,
      labour: bill.labour,
      adjustment: bill.adjustment,
      finePaid: bill.finePaid, standard: bill.standard, finePure: bill.finePure, billLabour: bill.billLabour, gstPct: bill.gstPct,
      dueDate: bill.dueDate,
      supplierName: entity.name,
      // items on the bill not yet labelled into stock
      toLabel: sql<number>`(select count(*) from item_purchased p where p.bill = ${bill.id} and not exists (select 1 from item_stock s where s.item = p.id) and not exists (select 1 from loose_stock_ledger l where l.source_table = 'item_purchased' and l.source_id = p.id))`.mapWith(Number),
    })
    .from(bill)
    .leftJoin(entity, eq(bill.supplier, entity.id))
    .orderBy(desc(bill.date), desc(bill.createdAt))
    .limit(500);

  return (
    <PurchasesList
      rows={purchases.map((purchase) => {
        const at = billPosition(purchase);
        return {
          id: purchase.id,
          date: dateOnly(purchase.date),
          supplier: purchase.supplierName ?? "Unknown",
          metal: purchase.metal,
          billAmt: at.rate ? purchase.billAmt : null,
          paidAmt: purchase.paidAmt,
          open: at.open,
          ratePending: at.ratePending,
          due: dueText(at),
          dueRupees: Math.max(0, at.rupeesDue),
          dueGrams: at.ratePending ? Math.max(0, at.gramsLeft) : 0,
          dueOn: purchase.dueDate ? dateOnly(purchase.dueDate) : null,
          credit: dueStatus(purchase.dueDate, at.open ? Math.max(at.rupeesDue, 1) : 0),
          toLabel: purchase.toLabel,
        };
      })}
    />
  );
}
