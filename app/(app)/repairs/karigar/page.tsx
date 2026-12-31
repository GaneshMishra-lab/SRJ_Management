import Link from "next/link";
import { asc, eq, inArray, isNotNull, or } from "drizzle-orm";
import { db } from "@/db";
import { entity } from "@/db/schema/entities";
import { itemRepairing, karigarEntry } from "@/db/schema/sales";
import { DataTable, linkClass, PageHeader } from "@/components/ui";
import { getCurrentUser } from "@/lib/dal";
import { karigarBalances } from "@/lib/karigar";
import { fineBalance, labourBalance } from "@/lib/karigar-format";

export default async function KarigarsPage() {
  await getCurrentUser();

  // Anyone a repair has been sent to, or with an entry on an account.
  const karigars = await db.select({ id: entity.id, name: entity.name }).from(entity)
    .where(or(
      inArray(entity.id, db.select({ id: itemRepairing.karigar }).from(itemRepairing).where(isNotNull(itemRepairing.karigar))),
      inArray(entity.id, db.select({ id: karigarEntry.karigar }).from(karigarEntry).where(eq(karigarEntry.karigar, entity.id))),
    ))
    .orderBy(asc(entity.name));
  const balances = await karigarBalances();

  return (
    <div className="space-y-6">
      <PageHeader title="Karigar accounts" subtitle="Fine metal (in 100) and labour owed to each karigar." back={{ href: "/repairs", label: "Repairs" }} />
      <DataTable
        head={["Karigar", "Gold", "Silver", "Labour"]}
        right={[1, 2, 3]}
        empty="No karigar yet. Send a repair to one first."
        rows={karigars.map((karigar) => {
          const balance = balances.get(karigar.id) ?? { gold: 0, silver: 0, labour: 0 };
          return [
            <Link key="n" href={`/repairs/karigar/${karigar.id}`} className={linkClass}>{karigar.name ?? "Unnamed"}</Link>,
            fineBalance(balance.gold),
            fineBalance(balance.silver),
            labourBalance(balance.labour),
          ];
        })}
      />
    </div>
  );
}
