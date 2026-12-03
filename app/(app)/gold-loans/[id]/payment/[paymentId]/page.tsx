import { notFound } from "next/navigation";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { entity } from "@/db/schema/entities";
import { goldLoan, goldLoanPayment } from "@/db/schema/sales";
import { moveGoldLoanPayment } from "@/app/actions/goldloans";
import { ActionForm } from "@/components/ActionForm";
import { Card, DateField, Notice, PageHeader } from "@/components/ui";
import { getCurrentUser } from "@/lib/dal";
import { isUuid } from "@/lib/form";
import { dateTime, inr, istDate, istTime, parseDbDate } from "@/lib/format";
import { isMovablePayment } from "@/lib/interest";
import { mayCorrect } from "@/lib/ledger";

const LABELS: Record<string, string> = { interest: "Interest received", principal: "Principal received", penalty: "Penalty received", topup: "More given" };

// Move one payment line of an open girvi to the day it really happened. Its cash ledger entry moves
// with it, and the interest and penalty are worked out again from the new day.
export default async function MoveGoldLoanPaymentPage({ params }: { params: Promise<{ id: string; paymentId: string }> }) {
  const user = await getCurrentUser();
  const { id, paymentId } = await params;
  if (!isUuid(id) || !isUuid(paymentId)) notFound();

  const [found] = await db
    .select({ payment: goldLoanPayment, loan: goldLoan, name: entity.name })
    .from(goldLoanPayment)
    .innerJoin(goldLoan, eq(goldLoanPayment.loan, goldLoan.id))
    .leftJoin(entity, eq(goldLoan.customer, entity.id))
    .where(and(eq(goldLoanPayment.id, paymentId), eq(goldLoanPayment.loan, id)));
  if (!found) notFound();
  const { payment, loan, name } = found;
  const header = (
    <PageHeader
      title="Change payment date"
      subtitle={`${name ?? "Unknown"} · ${loan.item ?? "Girvi"} pledged on ${dateTime(loan.date)}`}
      back={{ href: `/gold-loans/${id}`, label: loan.item ?? "Gold loan" }}
    />
  );

  const blocked = loan.status !== "active" ? "This loan is closed. Its payments can no longer be moved."
    : !isMovablePayment(payment.type) ? "Only interest, principal, penalty and more-given lines can be moved."
    : !mayCorrect(user.role, payment.date) ? `This payment is of ${dateTime(payment.date)}. Only the owner can move a payment of an earlier day.`
    : null;
  if (blocked) return <div className="space-y-6">{header}<Notice tone="bad">{blocked}</Notice></div>;

  const when = payment.date ? parseDbDate(payment.date) : null;
  return (
    <div className="space-y-6">
      {header}
      <Card title="As entered" hint={`${LABELS[payment.type ?? ""] ?? payment.type} · ${inr(payment.amt)}${payment.mode ? ` · ${payment.mode}` : ""} · ${dateTime(payment.date)}`}>
        <ActionForm action={moveGoldLoanPayment.bind(null, id, paymentId)} submitLabel="Save date" className="max-w-xl space-y-4">
          <DateField label="Date" day={when ? istDate(when) : undefined} clock={when ? istTime(when).slice(0, 5) : undefined} />
          <p className="text-[13px] text-fg-3">The cash book and day book move with it, and interest and penalty are worked out again. The old date is kept in the audit log.</p>
        </ActionForm>
      </Card>
    </div>
  );
}
