"use server";

import { and, eq, isNull, ne } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { entity } from "@/db/schema/entities";
import { itemSaleBill } from "@/db/schema/sales";
import { getCurrentUser, logAudit } from "@/lib/dal";
import { fail, FormState, isUuid, text, UserError } from "@/lib/form";
import { dateOnly } from "@/lib/format";

// The number printed on the bill book page a sale bill was written onto. Staff and owner; empty
// takes it off again. A number already on another bill is refused unless asked for, since a new
// book may start its numbers again.
export async function saveBookNo(id: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  if (!isUuid(id)) return { error: "Bill not found." };
  const bookNo = text(formData, "bookNo")?.trim().slice(0, 20) || null;
  try {
    await db.transaction(async (tx) => {
      const [before] = await tx.select().from(itemSaleBill).where(eq(itemSaleBill.id, id)).for("update");
      if (!before) throw new UserError("Bill not found.");
      if (bookNo && before.billSeries && formData.get("anyway") !== "on") {
        const [other] = await tx
          .select({ name: entity.name, date: itemSaleBill.date })
          .from(itemSaleBill)
          .leftJoin(entity, eq(itemSaleBill.customer, entity.id))
          .where(and(eq(itemSaleBill.billSeries, before.billSeries), eq(itemSaleBill.bookNo, bookNo), ne(itemSaleBill.id, id), isNull(itemSaleBill.cancelledAt)))
          .limit(1);
        if (other) throw new UserError(`Number ${bookNo} is already on the bill of ${other.name ?? "a customer"} dated ${dateOnly(other.date)}.`);
      }
      await tx.update(itemSaleBill).set({ bookNo, updatedAt: new Date() }).where(eq(itemSaleBill.id, id));
      await logAudit(tx, user.id, {
        tableName: "item_sale_bill", recordId: id, action: "update",
        oldValues: { bookNo: before.bookNo }, newValues: { bookNo },
      });
    });
  } catch (error) {
    return fail(error, "Could not save the number.");
  }
  revalidatePath(`/sales/${id}`);
  revalidatePath(`/sales/${id}/print`);
  return { success: bookNo ? `Saved: this bill is number ${bookNo}.` : "Number removed." };
}
