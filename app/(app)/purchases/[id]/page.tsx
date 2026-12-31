import Link from "next/link";
import { notFound } from "next/navigation";
import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { entity } from "@/db/schema/entities";
import { bill, billPayment, itemPurchased, itemStock, itemType, looseStockLedger, supplierFineEntry, supplierReturn, supplierReturnUse } from "@/db/schema/sales";
import { looseFromPurchase } from "@/lib/loose";
import { addBillFinePayment, addBillLangdiPayment, addBillPayment, payBillFromFineHeld, payBillFromLoan, setBillDueDate } from "@/app/actions/purchases";
import { RowLink } from "@/components/controls";
import { CreditFields } from "@/components/CreditFields";
import { Card, DateField, Field, ModeField, PageHeader, SelectField, Stats, StatusBadge } from "@/components/ui";
import { ActionForm } from "@/components/ActionForm";
import { getCurrentUser } from "@/lib/dal";
import { isUuid } from "@/lib/form";
import { creditDaysOf, dueStatus } from "@/lib/due";
import { dateOnly, dateTime, grams, inr, istDate, parseDbDate } from "@/lib/format";
import { billPosition, dueText, MILLIGRAM, PAISA } from "@/lib/purchase-calc";
import { billFineStandard, billStandard, fineHeld, loanBalance } from "@/lib/purchase-bill";
import { round3 } from "@/lib/pricing";
import { STANDARDS } from "@/lib/standards";
import { btn, linkClass, rowClass, stockStatus, tdClass, thClass } from "@/lib/styles";

// How each kind of payment line reads. Metal lines are counted in grams, the rest in rupees.
const PAID_BY: Record<string, string> = {
  cash: "Cash",
  online: "Online",
  return_credit: "Credit for a returned piece",
  loan: "From the supplier's loan account",
  to_loan: "Paid beyond the bill, moved to the supplier's loan account",
  fine: "Fine",
  langdi: "Langdi",
  fine_balance: "From fine the supplier holds",
  fine_to_balance: "Fine beyond the bill, now held by the supplier",
};

export default async function PurchaseBillPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  const { id } = await params;
  if (!isUuid(id)) notFound();

  const [purchase] = await db
    .select({ bill, supplierName: entity.name })
    .from(bill)
    .leftJoin(entity, eq(bill.supplier, entity.id))
    .where(eq(bill.id, id));
  if (!purchase) notFound();

  const items = await db
    .select({
      id: itemPurchased.id,
      wastage: itemPurchased.wastage,
      making: itemPurchased.making,
      extraCharges: itemPurchased.extraCharges,
      amt: itemPurchased.amt,
      netWeight: itemPurchased.netWeight,
      melting: itemPurchased.melting,
      billedType: itemPurchased.itemType,
      stockId: itemStock.id,
      label: itemStock.label,
      status: itemStock.status,
      stockType: itemStock.itemType,
      stockNet: itemStock.netWeight,
      // Set for loose metal (mani), which goes into the stock of its type by weight instead of being labelled.
      looseId: looseStockLedger.id,
      looseType: looseStockLedger.itemType,
      looseWeight: looseStockLedger.weight,
    })
    .from(itemPurchased)
    .leftJoin(itemStock, eq(itemStock.item, itemPurchased.id))
    .leftJoin(looseStockLedger, looseFromPurchase)
    .where(eq(itemPurchased.bill, id))
    .orderBy(asc(itemPurchased.createdAt), asc(itemPurchased.id));
  // A piece is named by the type it was labelled as; until then, by the type on the bill.
  const typeNames = new Map((await db.select({ id: itemType.id, name: itemType.name }).from(itemType)).map((type) => [type.id, type.name]));
  const toLabel = items.filter((item) => !item.stockId && !item.looseId).length;

  const payments = await db.select().from(billPayment).where(eq(billPayment.bill, id)).orderBy(asc(billPayment.date), asc(billPayment.createdAt));
  // Fine given beyond what the bill owed, which the supplier now holds for the shop.
  const beyond = payments.length
    ? await db.select({ payment: supplierFineEntry.billPayment, weight: supplierFineEntry.weight }).from(supplierFineEntry)
      .where(and(inArray(supplierFineEntry.billPayment, payments.map((p) => p.id)), eq(supplierFineEntry.mode, "excess")))
    : [];
  const beyondOf = new Map(beyond.map((row) => [row.payment, row.weight]));

  const taken = await db
    .select({ id: supplierReturnUse.id, fine: supplierReturnUse.fine, labour: supplierReturnUse.labour, piece: supplierReturn.item, label: itemStock.label, typeName: itemType.name })
    .from(supplierReturnUse)
    .innerJoin(supplierReturn, eq(supplierReturnUse.supplierReturn, supplierReturn.id))
    .innerJoin(itemStock, eq(supplierReturn.item, itemStock.id))
    .leftJoin(itemType, eq(itemStock.itemType, itemType.id))
    .where(eq(supplierReturnUse.bill, id));

  const b = purchase.bill;
  const at = billPosition(b);
  const standard = billStandard(b);
  const supplier = b.supplier;
  const [loan, held] = supplier ? await Promise.all([loanBalance(db, supplier), fineHeld(db, supplier, b.metal ?? "Gold")]) : [{ balance: 0 }, []];
  const credit = dueStatus(b.dueDate, at.open ? Math.max(at.rupeesDue, 1) : 0);
  const billDay = istDate(parseDbDate(b.date ?? b.createdAt));
  // Rupees can be paid while any labour is left, or (with a rate, or with one fixed now) for the fine.
  const rupeesPayable = at.open;
  // Built afresh for each card that shows it, so that each gets its own field id.
  const rateField = () => at.ratePending && (
    <Field
      label={`Rate to fix (₹ per gram of ${standard})`}
      name="rate"
      type="number"
      step="0.01"
      min="0"
      hint={at.labourLeft > PAISA
        ? `Needed only to pay beyond the ${inr(at.labourLeft)} of making and extra charges left. It fixes the bill's rate.`
        : "The making and extra charges are paid; to pay for the fine in rupees, enter the rate. It fixes the bill's rate."}
    />
  );

  return (
    <div className="space-y-6">
      <PageHeader
        back={{ href: "/purchases", label: "Purchases" }}
        title={<>
          {purchase.supplierName ?? "Unknown supplier"}
          <StatusBadge tone={at.open ? "warn" : "ok"}>{at.open ? "Pending" : "Paid"}</StatusBadge>
          {at.ratePending && at.open && <StatusBadge tone="info">Rate pending</StatusBadge>}
          {credit && credit.tone !== "neutral" && <StatusBadge tone={credit.tone}>{credit.label}</StatusBadge>}
        </>}
        subtitle={`${b.metal} bill of ${dateOnly(b.date)} · standard ${b.standard ?? "not recorded"} · ${at.rate ? `rate ${inr(at.rate)} per gram of ${standard}` : "rate not fixed"}`}
      >
        {user.role === "owner" && (
          <Link href={`/purchases/${id}/edit`} className={btn("secondary")} title="Correct a mistake on this bill: items, charges, rate, payment with the bill, supplier or day">Edit bill</Link>
        )}
      </PageHeader>

      <Stats items={[
        {
          name: b.finePure ? "Fine owed" : `Fine owed (in ${standard})`,
          value: grams(at.fine),
          note: [
            b.returnFine ? `after ${grams(b.returnFine)} off for returned pieces` : null,
            b.returnLabour ? `${inr(b.returnLabour)} of their charges off` : null,
            b.fineAdjustment ? `${b.fineAdjustment < 0 ? "less" : "plus"} ${grams(Math.abs(b.fineAdjustment))} adjustment` : null,
            `${inr(at.making)} making and extra charges`,
            at.gstPct ? `${inr(at.gst)} GST ${at.gstPct}%${at.rate ? "" : " on making so far"}` : null,
            at.billLabour ? `${inr(at.billLabour)} labour on the bill` : null,
            at.adjustment ? `${at.adjustment < 0 ? "less" : "plus"} ${inr(Math.abs(at.adjustment))} adjustment` : null,
          ].filter(Boolean).join(" · "),
        },
        { name: "Bill amount", value: at.rate ? inr(b.billAmt) : "Rate not fixed", note: at.rate ? undefined : "The fine is owed in grams" },
        {
          name: "Paid",
          value: [at.cash ? inr(at.cash) : null, at.finePaid ? grams(at.finePaid) : null].filter(Boolean).join(" + ") || inr(0),
        },
        {
          name: "Balance due",
          value: dueText(at),
          tone: credit?.tone === "bad" ? "bad" : at.open ? "accent" : undefined,
          note: !at.open ? undefined : at.rate
            ? `Or ${grams(at.gramsLeft)} fine${at.labourLeft > PAISA ? ` and ${inr(at.labourLeft)}` : ""}${b.dueDate ? ` · by ${dateOnly(b.dueDate)}` : ""}`
            : b.dueDate ? `By ${dateOnly(b.dueDate)}${credit ? ` · ${credit.label.toLowerCase()}` : ""}` : "No due date set",
        },
      ]} />

      <Card title="Pieces" hint={toLabel > 0 ? `As billed. ${toLabel} still to be added to stock.` : "As billed. All are in stock."} flush>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm text-fg-2">
            <thead>
              <tr>
                <th className={`${thClass} border-t`}>Piece</th>
                <th className={`${thClass} border-t text-right`}>Net weight</th>
                <th className={`${thClass} border-t text-right`}>Melting</th>
                <th className={`${thClass} border-t text-right`}>Wastage</th>
                <th className={`${thClass} border-t text-right`}>Making /g</th>
                <th className={`${thClass} border-t text-right`}>Extra</th>
                <th className={`${thClass} border-t text-right`}>{at.rate ? "Amount" : "Making and extra"}</th>
                <th className={`${thClass} border-t`}>Now</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => {
                const cells = (
                  <>
                    <td className={tdClass}>
                      {item.stockId
                        ? <Link href={`/inventory/${item.stockId}`} className="font-medium text-fg">{typeNames.get(item.stockType ?? "") ?? "Piece"} #{item.label ?? "-"}</Link>
                        : item.looseId
                          ? <Link href={`/inventory/loose/${item.looseType}`} className="font-medium text-fg">{typeNames.get(item.looseType ?? "") ?? "Loose metal"} · loose</Link>
                          : <Link href={`/inventory/label/${item.id}`} className="font-medium text-fg">{typeNames.get(item.billedType ?? "") ?? "Item"}</Link>}
                    </td>
                    <td className={`${tdClass} text-right tabular-nums`}>
                      {grams(item.netWeight)}
                      {/* The weight the shop put into stock, from its own scale, when it differs from the bill. */}
                      {(() => {
                        const scale = item.stockId ? item.stockNet : item.looseId ? item.looseWeight : null;
                        const diff = scale == null ? 0 : round3(scale - (item.netWeight ?? 0));
                        return Math.abs(diff) > MILLIGRAM ? <span className="block text-[12px] text-fg-3" title="Weight in stock, from the shop's scale">scale {diff > 0 ? "+" : "−"}{grams(Math.abs(diff))}</span> : null;
                      })()}
                    </td>
                    <td className={`${tdClass} text-right tabular-nums`}>{item.melting ?? 0}%</td>
                    <td className={`${tdClass} text-right tabular-nums`}>{item.wastage ?? 0}%</td>
                    <td className={`${tdClass} text-right tabular-nums`}>{inr(item.making)}</td>
                    <td className={`${tdClass} text-right tabular-nums`}>{inr(item.extraCharges)}</td>
                    <td className={`${tdClass} text-right text-fg tabular-nums`}>{inr(item.amt)}</td>
                    <td className={tdClass}>
                      {item.looseId
                        ? <StatusBadge tone="ok">In loose stock · {grams(item.looseWeight)}</StatusBadge>
                        : !item.stockId
                        ? <span className="inline-flex items-center gap-3"><StatusBadge tone="warn">To label</StatusBadge><Link href={`/inventory/label/${item.id}`} className={linkClass}>Add to stock</Link></span>
                        : stockStatus[item.status ?? ""]
                          ? <StatusBadge tone={stockStatus[item.status ?? ""].tone}>{stockStatus[item.status ?? ""].label}</StatusBadge>
                          : "-"}
                    </td>
                  </>
                );
                const href = item.stockId ? `/inventory/${item.stockId}` : item.looseId ? `/inventory/loose/${item.looseType}` : `/inventory/label/${item.id}`;
                return <RowLink key={item.id} href={href} className={rowClass}>{cells}</RowLink>;
              })}
            </tbody>
          </table>
        </div>
      </Card>

      {taken.length > 0 && (
        <Card title="Returned pieces taken off" hint="Sent back to the supplier earlier; already off what this bill owes.">
          <ul className="space-y-1 text-sm text-fg-2">
            {taken.map((row) => (
              <li key={row.id}>
                <Link href={`/inventory/${row.piece}`} className={linkClass}>{row.typeName ?? "Piece"} #{row.label ?? "-"}</Link>
                {" "}· {grams(row.fine)} fine{row.labour > 0 ? ` · ${inr(row.labour)} making and extra` : ""}
              </li>
            ))}
          </ul>
        </Card>
      )}

      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-2">
        <Card title="Payments" flush>
          {payments.length === 0 ? (
            <p className="px-5 pb-5 text-sm text-fg-3">No payments yet.</p>
          ) : (
            <ul>
              {payments.map((payment) => {
                const metal = payment.fineCredit !== null;
                const extra = beyondOf.get(payment.id);
                return (
                  <li key={payment.id} className="flex items-center justify-between gap-4 border-t border-line px-5 py-3">
                    <div className="min-w-0">
                      <p className="text-sm text-fg">
                        {PAID_BY[payment.mode ?? ""] ?? payment.mode}
                        {payment.mode === "fine" || payment.mode === "fine_balance" || payment.mode === "langdi"
                          ? <span className="text-fg-3"> · {grams(payment.fineWeight)} of {payment.standard}</span>
                          : null}
                      </p>
                      <p className="text-[13px] text-fg-3">
                        {dateTime(payment.date)}
                        {extra ? <> · {grams(extra)} of {standard} beyond the bill, held by the supplier</> : null}
                      </p>
                    </div>
                    <span className="shrink-0 text-sm text-fg tabular-nums">{metal ? grams(payment.fineCredit) : inr(payment.amt)}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>

        {rupeesPayable && (
          <Card title="Pay supplier" hint={at.ratePending && at.labourLeft > PAISA ? `Rupees go to the making and extra charges first (${inr(at.labourLeft)} left).` : undefined}>
            <ActionForm action={addBillPayment.bind(null, id)} submitLabel="Record payment">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field label="Amount (₹)" name="amt" type="number" step="0.01" min="0.01" max={at.rate ? at.rupeesDue : undefined} required />
                <ModeField label="Paid from" />
              </div>
              {rateField()}
              <DateField />
            </ActionForm>
          </Card>
        )}

        {rupeesPayable && loan.balance > PAISA && (
          <Card title="From the supplier's loan account" hint={`The supplier owes the shop ${inr(loan.balance)}. Using it here moves no cash.`}>
            <ActionForm action={payBillFromLoan.bind(null, id)} submitLabel="Use loan money">
              <Field label="Amount (₹)" name="amt" type="number" step="0.01" min="0.01" max={loan.balance} required />
              {rateField()}
              <DateField />
            </ActionForm>
          </Card>
        )}

        {at.gramsLeft > MILLIGRAM && (
          <Card title="Pay in fine" hint={`Takes grams off the ${grams(at.gramsLeft)} owed (${standard}); the rate does not come into it. Anything given beyond that is held by the supplier for the shop.`}>
            <ActionForm action={addBillFinePayment.bind(null, id)} submitLabel="Record fine payment">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field label="Fine weight given (g)" name="weight" type="number" step="0.001" min="0.001" required />
                <SelectField label="Standard given" name="standard" options={["995", "999"]} defaultValue={b.standard === "999" ? "999" : "995"} />
              </div>
              <DateField />
            </ActionForm>
          </Card>
        )}

        {at.gramsLeft > MILLIGRAM && held.length > 0 && (
          <Card title="From fine the supplier holds" hint={`The supplier holds ${held.map((row) => `${grams(row.weight)} of ${row.standard}`).join(" and ")} for the shop. No metal moves.`}>
            <ActionForm action={payBillFromFineHeld.bind(null, id)} submitLabel="Use held fine">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field label="Fine to use (g)" name="weight" type="number" step="0.001" min="0.001" max={held[0].weight} required />
                <SelectField label="Of" name="standard" options={held.map((row) => ({ value: row.standard, label: `${row.standard} (${grams(row.weight)} held)` }))} />
              </div>
              <DateField />
            </ActionForm>
          </Card>
        )}

        {at.gramsLeft > MILLIGRAM && (
          <Card title="Pay in langdi" hint="Fine = (weight − deduction) × (tested purity − agreed cut) ÷ standard. E.g. tested 76.2 with a 0.1 cut is valued at 76.1.">
            <ActionForm action={addBillLangdiPayment.bind(null, id)} submitLabel="Record langdi payment">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field label="Langdi weight (g)" name="weight" type="number" step="0.001" min="0.001" required />
                <Field label="Deduction (g)" name="deduction" type="number" step="0.001" min="0" defaultValue="0" />
                <Field label="Tested purity (%)" name="testedPurity" type="number" step="0.001" min="0" max="100" required />
                <Field label="Purity cut (%)" name="purityCut" type="number" step="0.001" min="0" max="100" defaultValue="0" />
                <SelectField label="Standard" name="standard" options={[...STANDARDS]} defaultValue={billFineStandard(b)} />
              </div>
              <DateField />
            </ActionForm>
          </Card>
        )}

        {at.open && (
          <Card
            title="Supplier's credit"
            hint={b.dueDate
              ? `To be paid by ${dateOnly(b.dueDate)}, ${creditDaysOf(billDay, b.dueDate)} days from the bill. Enter new days or a new date to change it; save both empty to remove it.`
              : "No due date yet. Days are counted from the bill's date."}
          >
            <ActionForm action={setBillDueDate.bind(null, id)} submitLabel="Save due date" tone="secondary">
              <CreditFields baseDay={billDay} />
            </ActionForm>
          </Card>
        )}
      </div>
    </div>
  );
}
