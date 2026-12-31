import { and, desc, eq, gt, gte, sql } from "drizzle-orm";
import { db } from "@/db";
import { oldItem, oldMetalOut } from "@/db/schema/sales";
import type { Tx } from "@/lib/entities";
import { UserError } from "@/lib/form";
import { round3 } from "@/lib/pricing";

// Old metal is one weight per metal, whoever it came from: what has been bought (and not refurbished
// or given back), less what has been melted or found short.

export const OLD_METALS = ["Gold", "Silver", "Phuli"] as const;
export type OldMetal = (typeof OLD_METALS)[number];
export const isOldMetal = (value: string): value is OldMetal => (OLD_METALS as readonly string[]).includes(value);

// Per metal: the weight left, and the average melting and cost per gram of what was bought.
export async function oldMetalPools(reader: Tx | typeof db = db) {
  const bought = await reader
    .select({
      metal: oldItem.metal,
      weight: sql<number>`coalesce(sum(${oldItem.weight}), 0)`.mapWith(Number),
      fine: sql<number>`coalesce(sum(${oldItem.weight} * coalesce(${oldItem.melting}, 0) / 100), 0)`.mapWith(Number),
      amt: sql<number>`coalesce(sum(${oldItem.amt}), 0)`.mapWith(Number),
    })
    .from(oldItem)
    // "melted" is how items left before old metal was kept as one weight.
    .where(eq(oldItem.status, "vault"))
    .groupBy(oldItem.metal);
  const gone = await reader
    .select({ metal: oldMetalOut.metal, weight: sql<number>`coalesce(sum(${oldMetalOut.melted} + ${oldMetalOut.short}), 0)`.mapWith(Number) })
    .from(oldMetalOut)
    .groupBy(oldMetalOut.metal);

  return (metal: OldMetal) => {
    const all = bought.find((row) => row.metal === metal);
    const weight = round3((all?.weight ?? 0) - (gone.find((row) => row.metal === metal)?.weight ?? 0));
    const per = (total: number) => (all && all.weight > 0 ? total / all.weight : 0);
    return { weight, melting: round3(per(all?.fine ?? 0) * 100), fine: round3(weight * per(all?.fine ?? 0)), amt: weight * per(all?.amt ?? 0) };
  };
}

// The latest melt of this metal since an item was bought, if any. An item bought before a melt may
// have been in it, however little was melted, so it can no longer be refurbished.
export async function meltedSince(reader: Tx | typeof db, metal: string, bought: string | null) {
  const [melt] = await reader.select({ date: oldMetalOut.date }).from(oldMetalOut)
    .where(and(eq(oldMetalOut.metal, metal), gt(oldMetalOut.melted, 0), bought ? gte(oldMetalOut.date, bought) : undefined))
    .orderBy(desc(oldMetalOut.date))
    .limit(1);
  return melt?.date ?? null;
}

// Held until the transaction ends, so two entries cannot take the same metal.
export const lockOldMetal = (tx: Tx) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('old_metal'))`);

// Called after an item is taken off the purchases (refurbished, deleted, given back): its weight
// must not already have been melted.
export async function assertOldMetalLeft(tx: Tx) {
  await lockOldMetal(tx);
  const pools = await oldMetalPools(tx);
  const short = OLD_METALS.find((metal) => pools(metal).weight < 0);
  if (short) throw new UserError(`There is not that much old ${short.toLowerCase()} left: it has already been melted or found short.`);
}
