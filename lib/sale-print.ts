import "server-only";
import { asc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { entity, miscItem } from "@/db/schema/entities";
import { itemSale, itemSaleBill, itemSaleDetails, itemSaleMisc, itemStock, itemType, oldItem } from "@/db/schema/sales";
import { round2 } from "@/lib/pricing";

// Everything a printed sale bill shows, read in one place for the print page.
export async function saleBillForPrint(id: string) {
  const [head] = await db
    .select({
      bill: itemSaleBill,
      name: entity.name, contact: entity.contact, address: entity.address, gstin: entity.gstin, pan: entity.pan,
    })
    .from(itemSaleBill)
    .leftJoin(entity, eq(itemSaleBill.customer, entity.id))
    .where(eq(itemSaleBill.id, id));
  if (!head) return null;

  const [lines, misc, payments, oldMetal] = await Promise.all([
    db
      .select({
        id: itemSale.id,
        label: sql<number | null>`coalesce(${itemSale.soldLabel}, ${itemStock.label})`.mapWith(Number),
        huid: itemStock.huid,
        typeName: itemType.name,
        pieces: itemSale.pieces,
        loose: sql<boolean>`${itemSale.item} is null`,
        // The weight billed: on the scale at the sale if it differed from the tag, else the tag's;
        // a loose line's own weight.
        weight: sql<number>`coalesce(${itemSale.soldWeight}, ${itemSale.tagWeight}, ${itemStock.netWeight}, ${itemSale.weight}, 0)`.mapWith(Number),
        melting: sql<number>`coalesce(${itemStock.melting}, ${itemSale.melting}, 0)`.mapWith(Number),
        metal: sql<string | null>`coalesce(${itemStock.metal}, ${itemType.metal})`,
        rate: itemSale.rate,
        makingPct: itemSale.makingPct,
        metalValue: itemSale.metalValue,
        makingAmt: itemSale.makingAmt,
        gst: itemSale.gst,
        amt: itemSale.amt,
      })
      .from(itemSale)
      .leftJoin(itemStock, eq(itemSale.item, itemStock.id))
      .leftJoin(itemType, sql`${itemType.id} = coalesce(${itemStock.itemType}, ${itemSale.itemType})`)
      .where(eq(itemSale.bill, id))
      .orderBy(asc(itemSale.createdAt), asc(sql`coalesce(${itemSale.soldLabel}, ${itemStock.label})`)),
    db
      .select({ id: itemSaleMisc.id, name: miscItem.name, unit: miscItem.unit, qty: itemSaleMisc.qty, unitPrice: itemSaleMisc.unitPrice, amt: itemSaleMisc.amt })
      .from(itemSaleMisc)
      .innerJoin(miscItem, eq(itemSaleMisc.item, miscItem.id))
      .where(eq(itemSaleMisc.bill, id))
      .orderBy(asc(itemSaleMisc.createdAt)),
    db.select({ mode: itemSaleDetails.mode, amt: itemSaleDetails.amtPaid, date: itemSaleDetails.date }).from(itemSaleDetails)
      .where(eq(itemSaleDetails.sale, id)).orderBy(asc(itemSaleDetails.date)),
    db.select({ metal: oldItem.metal, weight: oldItem.weight, melting: oldItem.melting, amt: oldItem.amt }).from(oldItem)
      .where(eq(oldItem.saleBill, id)).orderBy(asc(oldItem.createdAt)),
  ]);

  const b = head.bill;
  const gst = round2(lines.reduce((sum, line) => sum + (line.gst ?? 0), 0));
  // Before GST: metal and making of each line, and misc items (which carry no GST).
  const gross = round2(
    lines.reduce((sum, line) => sum + (line.metalValue ?? 0) + (line.makingAmt ?? 0), 0) + misc.reduce((sum, line) => sum + line.amt, 0),
  );
  const sgst = round2(gst / 2);
  return {
    bill: b,
    customer: { name: head.name, contact: head.contact, address: head.address, gstin: head.gstin, pan: head.pan, id: b.customer },
    lines,
    misc,
    payments,
    oldMetal,
    totals: {
      gross,
      sgst,
      cgst: round2(gst - sgst),
      withGst: round2(gross + gst),
      discount: b.discount ?? 0,
      net: b.totalAmt ?? 0,
      paid: b.paidAmt ?? 0,
      due: b.cancelledAt ? 0 : round2((b.totalAmt ?? 0) - (b.paidAmt ?? 0)),
    },
  };
}
export type PrintBill = NonNullable<Awaited<ReturnType<typeof saleBillForPrint>>>;
