import Link from "next/link";
import { desc, eq } from "drizzle-orm";
import { Plus } from "lucide-react";
import { db } from "@/db";
import { entity, users } from "@/db/schema/entities";
import { langdiLedger, oldItem, oldMetalOut } from "@/db/schema/sales";
import { OldMetalList } from "@/components/OldMetalList";
import { PageHeader, Stats } from "@/components/ui";
import { getCurrentUser } from "@/lib/dal";
import { grams, inr } from "@/lib/format";
import { OLD_METALS, oldMetalPools } from "@/lib/old-metal";
import { btn } from "@/lib/styles";

const oldItemSource = (item: { saleBill: string | null; order: string | null; goldLoan: string | null }) =>
  item.saleBill ? "Exchange on sale" : item.order ? "Advance on order" : item.goldLoan ? "Defaulted pledge" : "Bought";

export default async function OldGoldPage() {
  await getCurrentUser();

  const items = await db
    .select({ item: oldItem, customerName: entity.name })
    .from(oldItem)
    .leftJoin(entity, eq(oldItem.customer, entity.id))
    .orderBy(desc(oldItem.date), desc(oldItem.createdAt))
    .limit(200);
  const history = await db
    .select({ out: oldMetalOut, by: users.name, langdi: langdiLedger.weight })
    .from(oldMetalOut)
    .leftJoin(langdiLedger, eq(oldMetalOut.langdiEntry, langdiLedger.id))
    .leftJoin(users, eq(oldMetalOut.createdBy, users.id))
    .orderBy(desc(oldMetalOut.createdAt))
    .limit(100);
  const pools = await oldMetalPools();

  return (
    <div className="space-y-6">
      <PageHeader title="Old Gold" subtitle="Old metal bought, exchanged or taken over, and what became of it.">
        <Link href="/old-gold/new" className={btn()}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          Buy old metal
        </Link>
      </PageHeader>

      <Stats items={OLD_METALS.map((metal) => {
        const pool = pools(metal);
        return { name: `Old ${metal.toLowerCase()} in vault`, value: grams(pool.weight), note: `about ${grams(pool.fine)} fine · ${inr(pool.amt)}` };
      })} />

      <OldMetalList
        pools={OLD_METALS.map((metal) => ({ metal, weight: pools(metal).weight, melting: pools(metal).melting }))}
        history={history.map(({ out, by, langdi }) => ({ langdi, id: out.id, date: out.date, metal: out.metal, book: out.book, melted: out.melted, short: out.short, reason: out.reason, by: by ?? "-" }))}
        items={items.map(({ item, customerName }) => ({
          id: item.id,
          date: item.date,
          customer: customerName ?? "Unknown",
          metal: item.metal,
          weight: item.weight ?? 0,
          melting: item.melting ?? 0,
          amt: item.amt ?? 0,
          owed: (item.amt ?? 0) - (item.paidAmt ?? 0),
          source: oldItemSource(item),
          status: item.status,
        }))}
      />
    </div>
  );
}
