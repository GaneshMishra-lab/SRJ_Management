import "server-only";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { loan, loanEntry } from "@/db/schema/finance";
import { bill, billPayment, supplierFineEntry } from "@/db/schema/sales";
import { Tx } from "@/lib/entities";
import { UserError } from "@/lib/form";
import { round2, round3 } from "@/lib/pricing";
import { billPosition, finePrice, fineStandard, MILLIGRAM, rupeeCharges } from "@/lib/purchase-calc";
import { isStandard } from "@/lib/metal";
import type { Standard } from "@/lib/standards";

type Reader = Pick<typeof db, "select">;

// The bar the bill's rate is for, and the supplier asks fine in.
export const billStandard = (row: { standard: string | null }): Standard => (row.standard && isStandard(row.standard) ? row.standard : "995");
// The standard the bill's fine, fine paid and fine credits are counted in (lib/purchase-calc).
export const billFineStandard = (row: { standard: string | null; finePure: boolean }): Standard => fineStandard(billStandard(row), row.finePure);

// Open: rupees still due, or (while the rate is not fixed) fine still owed in grams. Matches
// billPosition().open, for the lists that pick unpaid bills in the database.
export const billOpen = sql<boolean>`(coalesce(${bill.billAmt}, 0) > coalesce(${bill.paidAmt}, 0) + 0.005
  or (${bill.rate} is null and coalesce(${bill.fine}, 0) > coalesce(${bill.finePaid}, 0) + 0.0005))`;

// Brings bill_amt, paid_amt and fine_paid in line with the bill's fine, labour and rate and the
// payments made on it. Every write to a bill or its payments ends with this.
export async function refreshBill(tx: Tx, billId: string) {
  const [row] = await tx.select().from(bill).where(eq(bill.id, billId));
  if (!row) throw new UserError("Bill not found.");
  const [sums] = await tx
    .select({
      cash: sql<number>`coalesce(sum(${billPayment.amt}) filter (where ${billPayment.fineCredit} is null), 0)`.mapWith(Number),
      fine: sql<number>`coalesce(sum(${billPayment.fineCredit}), 0)`.mapWith(Number),
    })
    .from(billPayment)
    .where(eq(billPayment.bill, billId));
  const rate = row.rate && row.rate > 0 ? row.rate : null;
  const price = finePrice(rate, billStandard(row), row.finePure);
  const finePaid = round3(sums.fine);
  const values = {
    rate,
    finePaid,
    billAmt: round2(rupeeCharges({ fine: row.fine ?? 0, price, making: row.labour ?? 0, billLabour: row.billLabour, gstPct: row.gstPct, adjustment: row.adjustment }).charges + (row.fine ?? 0) * price),
    paidAmt: round2(sums.cash + finePaid * price),
  };
  const [saved] = await tx.update(bill).set({ ...values, updatedAt: new Date() }).where(eq(bill.id, billId)).returning();
  return { row: saved, position: billPosition(saved) };
}

// The bill, locked for the rest of the transaction, and where it stands.
export async function lockBill(tx: Tx, billId: string) {
  const [row] = await tx.select().from(bill).where(eq(bill.id, billId)).for("update");
  if (!row) throw new UserError("Bill not found.");
  return { row, position: billPosition(row) };
}

// --- What the supplier owes the shop in rupees: their loan account (money the shop gave). ---

const signedLoan = sql<number>`coalesce(sum(case when ${loanEntry.type} = 'repayment' then -${loanEntry.amt} else ${loanEntry.amt} end), 0)`.mapWith(Number);

export async function loanBalance(executor: Reader, party: string) {
  const [account] = await executor.select({ id: loan.id }).from(loan).where(eq(loan.borrower, party));
  if (!account) return { accountId: null, balance: 0 };
  const [{ balance }] = await executor.select({ balance: signedLoan }).from(loanEntry).where(eq(loanEntry.loan, account.id));
  return { accountId: account.id, balance: round2(balance) };
}

export async function loanAccountFor(tx: Tx, party: string) {
  const [account] = await tx.insert(loan).values({ borrower: party })
    .onConflictDoUpdate({ target: loan.borrower, set: { updatedAt: new Date() } }).returning();
  return account.id;
}

// --- Fine the supplier holds for the shop: one balance per metal and standard. ---

export type FineHeld = { metal: string; standard: string; weight: number };

export async function fineHeld(executor: Reader, supplier: string, metal?: string): Promise<FineHeld[]> {
  const rows = await executor
    .select({
      metal: supplierFineEntry.metal,
      standard: supplierFineEntry.standard,
      weight: sql<number>`coalesce(sum(case when ${supplierFineEntry.type} = 'settled' then -${supplierFineEntry.weight} else ${supplierFineEntry.weight} end), 0)`.mapWith(Number),
    })
    .from(supplierFineEntry)
    .where(and(eq(supplierFineEntry.supplier, supplier), metal ? eq(supplierFineEntry.metal, metal) : undefined))
    .groupBy(supplierFineEntry.metal, supplierFineEntry.standard);
  return rows.map((row) => ({ ...row, weight: round3(row.weight) })).filter((row) => row.weight > MILLIGRAM);
}

// Whether a bill has money or fine tied to its supplier's accounts, which would be wrong on another supplier.
export async function tiedToSupplier(executor: Reader, billId: string) {
  const [row] = await executor
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(billPayment)
    .where(and(eq(billPayment.bill, billId), sql`${billPayment.mode} in ('loan', 'to_loan', 'fine_balance', 'fine_to_balance', 'return_credit')`));
  const [excess] = await executor
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(supplierFineEntry)
    .innerJoin(billPayment, eq(supplierFineEntry.billPayment, billPayment.id))
    .where(eq(billPayment.bill, billId));
  return row.n + excess.n > 0;
}
