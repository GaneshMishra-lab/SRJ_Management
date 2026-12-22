"use server";

import { eq, inArray } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { entity } from "@/db/schema/entities";
import { oldItem } from "@/db/schema/sales";
import { CORRECT_KINDS, correctionPlan, KIND_LABEL, PAGE, TABLE, TABLE_NAME, type CorrectKind } from "@/lib/customer-correct";
import { getCurrentUser, logAudit } from "@/lib/dal";
import { CUSTOMER_TYPES, resolveEntity } from "@/lib/entities";
import { fail, FormState, isUuid, text, UserError } from "@/lib/form";

// Owner only: puts a record entered under the wrong customer under the right one. What moves and
// what is refused is decided in lib/customer-correct.ts. A reason is required, for the audit log.
export async function correctCustomer(kind: CorrectKind, id: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  if (user.role !== "owner") return { error: "Only the owner can correct the customer." };
  if (!CORRECT_KINDS.includes(kind) || !isUuid(id)) return { error: "That record was not found." };
  const reason = text(formData, "reason");
  if (reason.length < 3) return { error: "Write the reason for the correction." };

  let newName: string | null = null;
  try {
    newName = await db.transaction(async (tx) => {
      const plan = await correctionPlan(tx, kind, id, true);
      if (!plan) throw new UserError("That record was not found.");
      if (plan.blocked) throw new UserError(plan.blocked);

      const target = await resolveEntity(tx, user.id, formData, "customer");
      const [person] = await tx.select({ id: entity.id, name: entity.name, type: entity.type }).from(entity).where(eq(entity.id, target));
      if (!person || !CUSTOMER_TYPES.includes(person.type as (typeof CUSTOMER_TYPES)[number])) throw new UserError("Choose a customer.");
      if (person.id === plan.customer) throw new UserError(`This ${KIND_LABEL[kind]} is already under ${person.name ?? "that customer"}.`);

      const table = TABLE[kind];
      await tx.update(table).set({ customer: person.id }).where(eq(table.id, id));
      if (plan.oldItems.length > 0) await tx.update(oldItem).set({ customer: person.id }).where(inArray(oldItem.id, plan.oldItems));

      const from = { customer: plan.customer, customerName: plan.customerName };
      const to = { customer: person.id, customerName: person.name, reason, correction: "customer" };
      await logAudit(tx, user.id, { tableName: TABLE_NAME[kind], recordId: id, action: "update", oldValues: from, newValues: to });
      for (const itemId of plan.oldItems) {
        await logAudit(tx, user.id, { tableName: "old_item", recordId: itemId, action: "update", oldValues: from, newValues: { ...to, withOrder: id } });
      }
      return person.name;
    });
  } catch (error) {
    return fail(error, "Could not correct the customer.");
  }

  revalidatePath(PAGE[kind]);
  revalidatePath(`${PAGE[kind]}/${id}`);
  if (kind === "order") revalidatePath("/old-gold");
  for (const path of ["/parties", "/ledgers", "/daybook", "/dashboard", "/sales/new"]) revalidatePath(path);
  return { success: `Moved to ${newName ?? "the new customer"}.` };
}
