import "server-only";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { karigarEntry } from "@/db/schema/sales";

// A karigar's account: pure grams of each metal (every standard brought to 100) and labour in
// rupees. Plus is what the shop owes them; minus is what they hold of the shop's.
export type KarigarBalance = { gold: number; silver: number; labour: number };

const pure = (metal: string) =>
  sql<number>`round(coalesce(sum(${karigarEntry.fine} * (case ${karigarEntry.standard} when '995' then 0.995 when '999' then 0.999 else 1 end)) filter (where ${karigarEntry.metal} = ${metal}), 0), 3)`.mapWith(Number);
const columns = {
  gold: pure("Gold"),
  silver: pure("Silver"),
  labour: sql<number>`coalesce(sum(${karigarEntry.labour}), 0)`.mapWith(Number),
};

export async function karigarBalance(karigar: string): Promise<KarigarBalance> {
  const [row] = await db.select(columns).from(karigarEntry).where(eq(karigarEntry.karigar, karigar));
  return row;
}

export async function karigarBalances() {
  const rows = await db.select({ karigar: karigarEntry.karigar, ...columns }).from(karigarEntry).groupBy(karigarEntry.karigar);
  return new Map(rows.map(({ karigar, ...balance }) => [karigar, balance]));
}
