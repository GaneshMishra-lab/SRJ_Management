import { notFound } from "next/navigation";
import { PageHeader } from "@/components/ui";
import { PurchaseForm } from "@/components/PurchaseForm";
import { purchaseEditData } from "@/lib/bill-forms";
import { requireOwner } from "@/lib/dal";
import { isUuid } from "@/lib/form";
import { dateOnly } from "@/lib/format";

// Correct a saved purchase bill in place. Owner only: it can change the cash book of the bill's day.
export default async function EditPurchasePage({ params }: { params: Promise<{ id: string }> }) {
  await requireOwner();
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const data = await purchaseEditData(id);
  if (!data) notFound();
  const { bill, suppliers, itemTypes, orders, returns, edit } = data;

  return (
    <div className="space-y-6">
      <PageHeader title="Edit bill" subtitle={`${bill.metal ?? ""} purchase bill of ${dateOnly(bill.date)}`.trim()} back={{ href: `/purchases/${id}`, label: "Bill" }} />
      <PurchaseForm suppliers={suppliers} itemTypes={itemTypes} orders={orders} returns={returns} edit={edit} />
    </div>
  );
}
