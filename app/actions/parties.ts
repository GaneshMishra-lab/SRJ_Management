"use server";

import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { entity } from "@/db/schema/entities";
import { parseBillDetails } from "@/lib/bill-details";
import { getCurrentUser, logAudit } from "@/lib/dal";
import { CUSTOMER_TYPES } from "@/lib/entities";
import { fail, FormState, isUuid, text, UserError } from "@/lib/form";

// A customer's address, GSTIN and PAN, printed on their Tax Invoices. Staff and owner; any field
// may be left empty.
export async function updateBillDetails(id: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  if (!isUuid(id)) return { error: "Customer not found." };
  try {
    const details = parseBillDetails({ address: text(formData, "address"), gstin: text(formData, "gstin"), pan: text(formData, "pan") });
    await db.transaction(async (tx) => {
      const [before] = await tx.select().from(entity).where(eq(entity.id, id)).for("update");
      if (!before || !CUSTOMER_TYPES.includes(before.type as (typeof CUSTOMER_TYPES)[number])) throw new UserError("Customer not found.");
      const [after] = await tx.update(entity).set({ ...details, updatedAt: new Date() }).where(eq(entity.id, id)).returning();
      await logAudit(tx, user.id, {
        tableName: "entity", recordId: id, action: "update",
        oldValues: { address: before.address, gstin: before.gstin, pan: before.pan },
        newValues: { address: after.address, gstin: after.gstin, pan: after.pan },
      });
    });
  } catch (error) {
    return fail(error, "Could not save the customer's details.");
  }
  revalidatePath(`/parties/${id}`);
  return { success: "Saved. They print on this customer's bills." };
}
