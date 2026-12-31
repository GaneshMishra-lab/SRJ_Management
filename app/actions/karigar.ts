"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { entity } from "@/db/schema/entities";
import { metalLedger } from "@/db/schema/ledger";
import { itemRepairing, karigarEntry, langdiLedger } from "@/db/schema/sales";
import { getCurrentUser, logAudit, requireOwner } from "@/lib/dal";
import { Tx } from "@/lib/entities";
import { entryDate, fail, FormState, isUuid, num, text, UserError } from "@/lib/form";
import { jobFine, jobLabour } from "@/lib/karigar-calc";
import { eraseCash, isCashMode, locationFor, mayCorrect, recordCash } from "@/lib/ledger";
import { isBullionStandard, isMetal, isStandard, langdiToFine, purityCutOf, recordMetal } from "@/lib/metal";
import { round2, round3 } from "@/lib/pricing";

function revalidateKarigar(karigar: string, repair?: string | null) {
  revalidatePath("/repairs");
  if (repair) revalidatePath(`/repairs/${repair}`);
  revalidatePath("/repairs/karigar");
  revalidatePath(`/repairs/karigar/${karigar}`);
  revalidatePath("/metal");
  revalidatePath("/ledgers");
  revalidatePath("/daybook");
  revalidatePath("/dashboard");
}

async function karigarName(tx: Tx, id: string) {
  const [row] = await tx.select({ name: entity.name }).from(entity).where(eq(entity.id, id));
  if (!row) throw new UserError("Karigar not found.");
  return row.name ?? "karigar";
}

const saved = async (tx: Tx, userId: number, values: typeof karigarEntry.$inferInsert) => {
  const [row] = await tx.insert(karigarEntry).values(values).returning();
  await logAudit(tx, userId, { tableName: "karigar_entry", recordId: row.id, action: "insert", newValues: row });
  return row;
};

// One line of what a repair took: metal in the karigar's purity, and their making and extra charges.
export async function addKarigarJob(repairId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  if (!isUuid(repairId)) return { error: "Repair not found." };
  const metal = text(formData, "metal");
  const standard = text(formData, "standard");
  const weight = round3(num(formData, "weight"));
  const melting = round3(num(formData, "melting"));
  const wastage = round3(num(formData, "wastage"));
  const making = round2(num(formData, "making"));
  const extra = round2(num(formData, "extra"));

  if (!isMetal(metal) || !isStandard(standard)) return { error: "Choose the metal and the standard." };
  if (weight < 0 || melting < 0 || wastage < 0 || making < 0 || extra < 0) return { error: "Nothing here can be below zero." };
  if (weight > 0 && !(melting > 0 && melting <= 100)) return { error: "Enter the melting of the metal used." };
  if (weight === 0 && making > 0) return { error: "Making is per gram: enter the weight, or put the amount under extra charges." };
  const fine = weight > 0 ? jobFine(weight, melting, wastage, standard) : 0;
  const labour = jobLabour(weight, making, extra);
  if (fine === 0 && labour === 0) return { error: "Enter the metal used, or the charges." };

  let karigar = "";
  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const [repair] = await tx.select().from(itemRepairing).where(eq(itemRepairing.id, repairId)).for("update");
      if (!repair?.karigar) throw new UserError("Send the item to a karigar first.");
      karigar = repair.karigar;
      await saved(tx, user.id, {
        date, karigar, repair: repairId, type: "job", metal, standard, fine, labour,
        weight: weight || null, melting: weight ? melting : null, wastage: weight ? wastage : null,
        making: making || null, extra: extra || null, note: repair.desc,
      });
    });
  } catch (error) {
    return fail(error, "Could not save the karigar's charge.");
  }
  revalidateKarigar(karigar, repairId);
  return { success: "Added to the karigar's account." };
}

// Fine bullion handed to the karigar, out of the shop's fine metal.
export async function giveKarigarFine(karigar: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  if (!isUuid(karigar)) return { error: "Karigar not found." };
  const metal = text(formData, "metal");
  const standard = text(formData, "standard");
  const weight = round3(num(formData, "weight"));
  if (!isMetal(metal) || !isBullionStandard(standard)) return { error: "Choose the metal and its standard." };
  if (weight <= 0) return { error: "Enter the weight given." };

  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const name = await karigarName(tx, karigar);
      const row = await saved(tx, user.id, {
        date, karigar, type: "fine", metal, standard, weight, fine: -weight, note: text(formData, "note") || null,
      });
      await recordMetal(tx, {
        metal, standard, direction: "out", weight, sourceTable: "karigar_entry", sourceId: row.id, desc: `Fine given to ${name}`, date,
      });
    });
  } catch (error) {
    return fail(error, "Could not record the metal given.");
  }
  revalidateKarigar(karigar);
  return { success: "Fine recorded." };
}

// Langdi handed to the karigar, counted at the purity agreed for this trade.
export async function giveKarigarLangdi(karigar: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  if (!isUuid(karigar)) return { error: "Karigar not found." };
  const metal = text(formData, "metal");
  const standard = text(formData, "standard");
  const weight = round3(num(formData, "weight"));
  const testedPurity = round3(num(formData, "testedPurity"));
  const deduction = round3(num(formData, "deduction"));
  if (!isMetal(metal) || !isStandard(standard)) return { error: "Choose the metal and the standard." };
  if (weight <= 0) return { error: "Enter the langdi weight given." };
  if (testedPurity <= 0 || testedPurity > 100) return { error: "Tested purity must be between 0 and 100." };
  if (deduction < 0 || deduction >= weight) return { error: "Refining deduction must be less than the weight." };
  const cutOrError = purityCutOf(formData.get("purityCut"), testedPurity);
  if ("error" in cutOrError) return cutOrError;
  const { cut } = cutOrError;
  const fine = langdiToFine(weight, round3(testedPurity - cut), deduction, standard);

  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const name = await karigarName(tx, karigar);
      const row = await saved(tx, user.id, {
        date, karigar, type: "langdi", metal, standard, weight, fine: -fine, note: text(formData, "note") || null,
      });
      await tx.insert(langdiLedger).values({
        date, metal, direction: "out", weight, testedPurity, purityCut: cut || null, refiningDeduction: deduction,
        fineWeight: fine, standard, sourceTable: "karigar_entry", sourceId: row.id, entity: karigar, desc: `Given to ${name}`,
      });
    });
  } catch (error) {
    return fail(error, "Could not record the langdi given.");
  }
  revalidateKarigar(karigar);
  return { success: "Langdi recorded." };
}

// Money paid: either for metal owed, at a rate agreed per gram, or for labour.
export async function payKarigar(karigar: string, type: "metal_cash" | "labour_cash", _prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  if (!isUuid(karigar)) return { error: "Karigar not found." };
  const forMetal = type === "metal_cash";
  const mode = text(formData, "mode");
  const metal = text(formData, "metal");
  const standard = text(formData, "standard");
  const weight = round3(num(formData, "weight"));
  const rate = round2(num(formData, "rate"));
  const amt = forMetal ? round2(weight * rate) : round2(num(formData, "amt"));
  if (!isCashMode(mode)) return { error: "Choose cash or online." };
  if (forMetal && (!isMetal(metal) || !isStandard(standard))) return { error: "Choose the metal and the standard." };
  if (forMetal && (weight <= 0 || rate <= 0)) return { error: "Enter the grams paid for and the rate agreed." };
  if (amt <= 0) return { error: "Enter an amount above zero." };

  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      const name = await karigarName(tx, karigar);
      const row = await saved(tx, user.id, {
        date, karigar, type, amt, mode, note: text(formData, "note") || null,
        ...(forMetal ? { metal, standard, weight, rate, fine: -weight } : { labour: -amt }),
      });
      await recordCash(tx, {
        direction: "out", amt, location: locationFor(mode), sourceTable: "karigar_entry", sourceId: row.id,
        desc: forMetal ? `Paid ${name} for ${weight} g ${metal}` : `Paid ${name} for labour`, date,
      });
    });
  } catch (error) {
    return fail(error, "Could not record the payment.");
  }
  revalidateKarigar(karigar);
  return { success: "Payment recorded." };
}

// What already stood between the shop and a karigar before this account was kept. Owner only.
export async function addKarigarOpening(karigar: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const owner = await requireOwner();
  if (!isUuid(karigar)) return { error: "Karigar not found." };
  const what = text(formData, "what");
  const sign = text(formData, "side") === "holds" ? -1 : 1;
  const value = num(formData, "value");
  if (value <= 0) return { error: "Enter a figure above zero." };
  if (what !== "Gold" && what !== "Silver" && what !== "labour") return { error: "Choose what the balance is in." };

  try {
    const date = entryDate(formData);
    await db.transaction(async (tx) => {
      await karigarName(tx, karigar);
      await saved(tx, owner.id, {
        date, karigar, type: "opening", note: text(formData, "note") || null,
        ...(what === "labour" ? { labour: sign * round2(value) } : { metal: what, standard: "100", fine: sign * round3(value) }),
      });
    });
  } catch (error) {
    return fail(error, "Could not save the opening balance.");
  }
  revalidateKarigar(karigar);
  return { success: "Opening balance added." };
}

// Takes an entry out of the account, with the metal, langdi and cash it moved.
export async function removeKarigarEntry(entryId: string): Promise<FormState> {
  const user = await getCurrentUser();
  if (!isUuid(entryId)) return { error: "Entry not found." };
  let done: typeof karigarEntry.$inferSelect | undefined;
  try {
    await db.transaction(async (tx) => {
      const [row] = await tx.delete(karigarEntry).where(eq(karigarEntry.id, entryId)).returning();
      if (!row) throw new UserError("That entry was already removed.");
      if (!mayCorrect(user.role, row.date)) throw new UserError("Only the owner can remove an entry from an earlier day.");
      await tx.delete(metalLedger).where(and(eq(metalLedger.sourceTable, "karigar_entry"), eq(metalLedger.sourceId, entryId)));
      await tx.delete(langdiLedger).where(and(eq(langdiLedger.sourceTable, "karigar_entry"), eq(langdiLedger.sourceId, entryId)));
      await eraseCash(tx, "karigar_entry", entryId);
      await logAudit(tx, user.id, { tableName: "karigar_entry", recordId: entryId, action: "delete", oldValues: row });
      done = row;
    });
  } catch (error) {
    return fail(error, "Could not remove the entry.");
  }
  if (done) revalidateKarigar(done.karigar, done.repair);
  return { success: "Removed." };
}
