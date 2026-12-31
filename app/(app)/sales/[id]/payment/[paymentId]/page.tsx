import { notFound } from "next/navigation";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { entity } from "@/db/schema/entities";
import { itemSaleBill, itemSaleDetails } from "@/db/schema/sales";
import { moveSalePayment } from "@/app/actions/sales";
import { ActionForm } from "@/components/ActionForm";
import { Card, DateField, Notice, PageHeader } from "@/components/ui";
import { getCurrentUser } from "@/lib/dal";
import { isUuid } from "@/lib/form";
import { dateOnly, dateTime, inr, istDate, istTime, parseDbDate } from "@/lib/format";
import { isCashMode, mayCorrect } from "@/lib/ledger";

// Move one cash or online payment on a sale bill to the day it was really received. Its cash
// ledger entry moves with it.
export default async function MoveSalePaymentPage({ params }: { params: Promise<{ id: string; paymentId: string }> }) {
  const user = await getCurrentUser();
  const { id, paymentId } = await params;
  if (!isUuid(id) || !isUuid(paymentId)) notFound();

  const [found] = await db
    .select({ payment: itemSaleDetails, bill: itemSaleBill, name: entity.name })
    .from(itemSaleDetails)
    .innerJoin(itemSaleBill, eq(itemSaleDetails.sale, itemSaleBill.id))
    .leftJoin(entity, eq(itemSaleBill.customer, entity.id))
    .where(and(eq(itemSaleDetails.id, paymentId), eq(itemSaleDetails.sale, id)));
  if (!found) notFound();
  const { payment, bill, name } = found;
  const header = (
    <PageHeader
      title="Change payment date"
      subtitle={`${name ?? "Unknown"} · Bill of ${dateOnly(bill.date)}`}
      back={{ href: `/sales/${id}`, label: "Sale bill" }}
    />
  );

  const blocked = bill.cancelledAt ? "This bill is cancelled. Its payments can no longer be moved."
    : !isCashMode(payment.mode ?? "") ? "Only cash and online payments can be moved."
    : !mayCorrect(user.role, payment.date) ? `This payment is of ${dateTime(payment.date)}. Only the owner can move a payment of an earlier day.`
    : null;
  if (blocked) return <div className="space-y-6">{header}<Notice tone="bad">{blocked}</Notice></div>;

  const when = payment.date ? parseDbDate(payment.date) : null;
  return (
    <div className="space-y-6">
      {header}
      <Card title="As entered" hint={`${inr(payment.amtPaid)} · ${payment.mode} · ${dateTime(payment.date)}`}>
        <ActionForm action={moveSalePayment.bind(null, id, paymentId)} submitLabel="Save date" className="max-w-xl space-y-4">
          <DateField label="Date" day={when ? istDate(when) : undefined} clock={when ? istTime(when).slice(0, 5) : undefined} />
          <p className="text-[13px] text-fg-3">The cash book and day book move with it. The old date is kept in the audit log.</p>
        </ActionForm>
      </Card>
    </div>
  );
}
