import Link from "next/link";
import { notFound } from "next/navigation";
import { Pencil } from "lucide-react";
import { and, asc, eq, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { entity, miscItem } from "@/db/schema/entities";
import { lendEntry, loanEntry } from "@/db/schema/finance";
import { cashLedger } from "@/db/schema/ledger";
import { itemLabelChange, itemRepairingPayment, itemSale, itemSaleBill, itemSaleDetails, itemSaleMisc, itemStock, itemType, itemWeightChange, saleReturn } from "@/db/schema/sales";
import { addSalePayment, cancelSale, discountSaleDue } from "@/app/actions/sales";
import { ActionForm } from "@/components/ActionForm";
import { RowLink } from "@/components/controls";
import { Card, DateField, Field, ModeField, Notice, PageHeader, Stats, StatusBadge } from "@/components/ui";
import { getCurrentUser } from "@/lib/dal";
import { isUuid } from "@/lib/form";
import { billNoLabel } from "@/lib/bill-number";
import { dateOnly, dateTime, grams, inr, istDate, parseDbDate } from "@/lib/format";
import { isCashMode, mayCorrect } from "@/lib/ledger";
import { round2 } from "@/lib/pricing";
import { btn, iconButtonClass, linkClass, rowClass, tdClass, thClass } from "@/lib/styles";

export default async function SaleBillPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  const { id } = await params;
  if (!isUuid(id)) notFound();

  const [sale] = await db
    .select({ bill: itemSaleBill, customerName: entity.name, customerContact: entity.contact })
    .from(itemSaleBill)
    .leftJoin(entity, eq(itemSaleBill.customer, entity.id))
    .where(eq(itemSaleBill.id, id));
  if (!sale) notFound();

  const lines = await db
    .select({
      id: itemSale.id,
      rate: itemSale.rate,
      makingPct: itemSale.makingPct,
      metalValue: itemSale.metalValue,
      makingAmt: itemSale.makingAmt,
      gst: itemSale.gst,
      amt: itemSale.amt,
      stockId: itemStock.id,
      label: sql<number | null>`coalesce(${itemSale.soldLabel}, ${itemStock.label})`.mapWith(Number),
      // A loose line has no stock piece and carries its own weight and melting.
      netWeight: sql<number | null>`coalesce(${itemSale.soldWeight}, ${itemSale.tagWeight}, ${itemStock.netWeight}, ${itemSale.weight})`.mapWith(Number),
      melting: sql<number | null>`coalesce(${itemStock.melting}, ${itemSale.melting})`.mapWith(Number),
      // The tag's weight, when the piece was billed at another (soldWeight).
      tagWeight: sql<number | null>`coalesce(${itemSale.tagWeight}, ${itemStock.netWeight})`.mapWith(Number),
      soldWeight: itemSale.soldWeight,
      typeName: itemType.name,
      looseTypeId: itemSale.itemType,
      pieces: itemSale.pieces,
    })
    .from(itemSale)
    .leftJoin(itemStock, eq(itemSale.item, itemStock.id))
    .leftJoin(itemType, sql`${itemType.id} = coalesce(${itemStock.itemType}, ${itemSale.itemType})`)
    .where(eq(itemSale.bill, id))
    .orderBy(asc(itemType.name), asc(itemStock.label));

  // Misc items (stones and the like) sold on the bill, by quantity.
  const miscLines = await db
    .select({ id: itemSaleMisc.id, qty: itemSaleMisc.qty, unitPrice: itemSaleMisc.unitPrice, amt: itemSaleMisc.amt, name: miscItem.name, unit: miscItem.unit })
    .from(itemSaleMisc)
    .innerJoin(miscItem, eq(itemSaleMisc.item, miscItem.id))
    .where(eq(itemSaleMisc.bill, id))
    .orderBy(asc(itemSaleMisc.createdAt));

  const payments = await db.select().from(itemSaleDetails).where(eq(itemSaleDetails.sale, id)).orderBy(asc(itemSaleDetails.date));
  // The customer's सावकारी account, when money it held paid part of the bill.
  const [heldOn] = payments.some((payment) => payment.mode === "lend")
    ? await db.select({ lend: lendEntry.lend }).from(lendEntry).where(and(eq(lendEntry.sale, id), eq(lendEntry.mode, "sale")))
    : [];

  // Lines of this bill brought back later, and pieces this bill took back from earlier bills.
  const returnedFrom = await db.select().from(saleReturn).where(eq(saleReturn.fromBill, id));
  const tookBack = await db
    .select({
      ret: saleReturn,
      fromDate: itemSaleBill.date,
      label: sql<number | null>`coalesce(${itemSale.soldLabel}, ${itemStock.label})`.mapWith(Number),
      newLabel: itemLabelChange.newLabel, // what it was tagged as when it came back
      stockId: itemStock.id,
      typeName: itemType.name,
      pieces: itemSale.pieces,
      newWeight: itemWeightChange.newNet, // weighed again as it came back
      netWeight: sql<number | null>`coalesce(${itemSale.soldWeight}, ${itemSale.tagWeight}, ${itemStock.netWeight}, ${itemSale.weight})`.mapWith(Number),
    })
    .from(saleReturn)
    .innerJoin(itemSale, eq(saleReturn.line, itemSale.id))
    .innerJoin(itemSaleBill, eq(saleReturn.fromBill, itemSaleBill.id))
    .leftJoin(itemStock, eq(itemSale.item, itemStock.id))
    .leftJoin(itemType, sql`${itemType.id} = coalesce(${itemStock.itemType}, ${itemSale.itemType})`)
    .leftJoin(itemWeightChange, and(eq(itemWeightChange.item, itemSale.item), eq(itemWeightChange.againstBill, saleReturn.againstBill)))
    .leftJoin(itemLabelChange, and(eq(itemLabelChange.item, itemSale.item), eq(itemLabelChange.againstBill, saleReturn.againstBill)))
    .where(eq(saleReturn.againstBill, id))
    .orderBy(asc(saleReturn.createdAt));
  // Where the credit for them went, besides this bill.
  const [creditBills, creditLoans, creditRepairs, creditKept, creditRefund] = tookBack.length === 0 ? [[], [], [], [], []] : await Promise.all([
    db.select({ sale: itemSaleDetails.sale, amt: itemSaleDetails.amtPaid }).from(itemSaleDetails).where(and(eq(itemSaleDetails.returnBill, id), ne(itemSaleDetails.sale, id))),
    db.select({ amt: loanEntry.amt }).from(loanEntry).where(eq(loanEntry.returnBill, id)),
    db.select({ amt: itemRepairingPayment.amt }).from(itemRepairingPayment).where(eq(itemRepairingPayment.returnBill, id)),
    db.select({ amt: lendEntry.amt, lend: lendEntry.lend }).from(lendEntry).where(and(eq(lendEntry.sale, id), eq(lendEntry.mode, "sale_return"))),
    db.select({ amt: cashLedger.amt, location: cashLedger.location }).from(cashLedger).where(and(eq(cashLedger.sourceTable, "sale_return_refund"), eq(cashLedger.sourceId, id))),
  ]);
  const total = (rows: { amt: number | null }[]) => round2(rows.reduce((sum, row) => sum + (row.amt ?? 0), 0));

  const b = sale.bill;
  const cancelled = !!b.cancelledAt;
  const withGst = Boolean(b.gstPct);
  // Nothing is owed on a cancelled bill.
  const due = cancelled ? 0 : round2((b.totalAmt ?? 0) - (b.paidAmt ?? 0));
  const reversals = cancelled
    ? await db.select().from(cashLedger).where(and(eq(cashLedger.sourceTable, "item_sale_bill"), eq(cashLedger.sourceId, id)))
    : [];
  const cashReceived = round2(
    payments.filter((payment) => payment.mode === "cash" || payment.mode === "online").reduce((sum, payment) => sum + (payment.amtPaid ?? 0), 0),
  );

  return (
    <div className="space-y-6">
      <PageHeader
        back={{ href: "/sales", label: "Sales" }}
        title={
          <>
            {sale.customerName ?? "Unknown customer"}
            <StatusBadge tone={cancelled ? "bad" : due > 0 ? "warn" : "ok"}>{cancelled ? "Cancelled" : due > 0 ? "Pending" : "Paid"}</StatusBadge>
          </>
        }
        subtitle={`${withGst ? "Tax invoice" : "Estimate"} ${billNoLabel(b)} of ${dateOnly(b.date)} · ${withGst ? `GST ${b.gstPct}%` : "No GST"}${sale.customerContact ? ` · ${sale.customerContact}` : ""}`}
      >
        <Link href={`/sales/${id}/print`} className={btn("secondary")} title="Open the bill as printed, to print or save as PDF">Print</Link>
        {!cancelled && user.role === "owner" && (
          <Link href={`/sales/${id}/edit`} className={btn("secondary")} title="Correct a mistake on this bill: pieces, prices, payment, customer or day">Edit bill</Link>
        )}
      </PageHeader>

      {cancelled && (
        <Notice tone="bad" title={`Cancelled on ${dateOnly(b.cancelledAt)}`}>
          <p>Reason: {b.cancelReason}</p>
          <p>
            The pieces are back in stock and nothing is owed on this bill.
            {payments.some((payment) => payment.mode === "bc") ? " What was taken from a BC is on the BC again." : ""}
            {heldOn ? " The money the shop held for the customer and used here is held again." : ""}
          </p>
          {reversals.map((entry) => (
            <p key={entry.id}>{inr(entry.amt)} reversed out of the {entry.location === "vault" ? "vault" : "bank account"} on {dateOnly(entry.date)}.</p>
          ))}
          <p className="mt-2">
            <Link href={`/sales/new?date=${istDate(parseDbDate(b.date ?? b.createdAt))}`} className={linkClass}>Enter the corrected bill</Link>
            {" "}with this bill&apos;s date, and set its payment date to the day the correction is made.
          </p>
        </Notice>
      )}

      <Stats items={[
        { name: "Computed amount", value: inr(b.computedAmt) },
        { name: "Discount", value: inr(b.discount) },
        { name: "Bill total", value: inr(b.totalAmt) },
        { name: "Balance due", value: inr(due), tone: due > 0 ? "accent" : undefined },
      ]} />

      <Card title="Pieces" flush>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm text-fg-2">
            <thead>
              <tr>
                <th className={`${thClass} border-t`}>Piece</th>
                <th className={`${thClass} border-t text-right`}>Weight / qty</th>
                <th className={`${thClass} border-t text-right`}>Rate</th>
                <th className={`${thClass} border-t text-right`}>Metal</th>
                <th className={`${thClass} border-t text-right`}>Making</th>
                {withGst && <th className={`${thClass} border-t text-right`}>GST</th>}
                <th className={`${thClass} border-t text-right`}>Amount</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((line) => {
                const href = line.stockId ? `/inventory/${line.stockId}` : `/inventory/loose/${line.looseTypeId}`;
                return (
                <RowLink key={line.id} href={href} className={rowClass}>
                  <td className={tdClass}>
                    <Link href={href} className="font-medium text-fg">
                      {line.stockId ? `${line.typeName ?? "Piece"} #${line.label ?? "-"}` : `${line.typeName ?? "Loose metal"} · ${line.pieces ? `${line.pieces} pcs` : "loose"}`}
                    </Link>
                    <span className="ml-2 text-fg-3">{line.melting ?? 0}%</span>
                    {(() => {
                      const ret = returnedFrom.find((row) => row.line === line.id);
                      return ret ? (
                        <Link href={`/sales/${ret.againstBill}`} className={`ml-2 text-[13px] ${linkClass}`}>Returned on {dateOnly(ret.date)}</Link>
                      ) : null;
                    })()}
                  </td>
                  <td className={`${tdClass} text-right tabular-nums`}>
                    {grams(line.netWeight)}
                    {line.soldWeight != null && <span className="block text-[13px] text-fg-3">tag {grams(line.tagWeight)}</span>}
                  </td>
                  <td className={`${tdClass} text-right tabular-nums`}>{inr(line.rate)}</td>
                  <td className={`${tdClass} text-right tabular-nums`}>{inr(line.metalValue)}</td>
                  <td className={`${tdClass} text-right tabular-nums`}>{inr(line.makingAmt)} <span className="text-fg-3">({line.makingPct ?? 0}%)</span></td>
                  {withGst && <td className={`${tdClass} text-right tabular-nums`}>{inr(line.gst)}</td>}
                  <td className={`${tdClass} text-right text-fg tabular-nums`}>{inr(line.amt)}</td>
                </RowLink>
                );
              })}
              {miscLines.map((line) => (
                <RowLink key={line.id} href="/misc" className={rowClass}>
                  <td className={tdClass}>
                    <Link href="/misc" className="font-medium text-fg">{line.name ?? "Misc item"}</Link>
                    <span className="ml-2 text-fg-3">misc</span>
                  </td>
                  <td className={`${tdClass} text-right tabular-nums`}>{line.qty} {line.unit ?? ""}</td>
                  <td className={`${tdClass} text-right tabular-nums`}>{inr(line.unitPrice)}{line.unit ? <span className="text-fg-3"> /{line.unit}</span> : null}</td>
                  <td className={`${tdClass} text-right text-fg-3`}>-</td>
                  <td className={`${tdClass} text-right text-fg-3`}>-</td>
                  {withGst && <td className={`${tdClass} text-right text-fg-3`}>-</td>}
                  <td className={`${tdClass} text-right text-fg tabular-nums`}>{inr(line.amt)}</td>
                </RowLink>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      {tookBack.length > 0 && (
        <Card
          title="Credit note: pieces returned"
          hint="Pieces the customer brought back from earlier bills, back in stock. Tag each with its new label, shown beside the old one. The GST on them is reversed."
          flush
        >
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm text-fg-2">
              <thead>
                <tr>
                  <th className={`${thClass} border-t`}>Piece</th>
                  <th className={`${thClass} border-t`}>Bought on</th>
                  <th className={`${thClass} border-t text-right`}>Weight</th>
                  <th className={`${thClass} border-t text-right`}>Value</th>
                  <th className={`${thClass} border-t text-right`}>GST reversed</th>
                  <th className={`${thClass} border-t text-right`}>Credit</th>
                </tr>
              </thead>
              <tbody>
                {tookBack.map((row) => (
                  <tr key={row.ret.id} className={rowClass}>
                    <td className={tdClass}>
                      <Link href={row.stockId ? `/inventory/${row.stockId}` : `/sales/${row.ret.fromBill}`} className="font-medium text-fg">
                        {row.stockId ? `${row.typeName ?? "Piece"} #${row.label ?? "-"}` : `${row.typeName ?? "Loose metal"}${row.pieces ? ` · ${row.pieces} pcs` : ""}`}
                      </Link>
                      {row.newLabel != null && <span className="block text-[13px] text-fg-3">now #{row.newLabel}</span>}
                    </td>
                    <td className={tdClass}><Link href={`/sales/${row.ret.fromBill}`} className={linkClass}>Bill of {dateOnly(row.fromDate)}</Link></td>
                    <td className={`${tdClass} text-right tabular-nums`}>
                      {grams(row.netWeight)}
                      {row.newWeight != null && <span className="block text-[13px] text-fg-3">in stock at {grams(row.newWeight)}</span>}
                    </td>
                    <td className={`${tdClass} text-right tabular-nums`}>{inr(round2(row.ret.amt - row.ret.gst))}</td>
                    <td className={`${tdClass} text-right tabular-nums`}>{inr(row.ret.gst)}</td>
                    <td className={`${tdClass} text-right text-fg tabular-nums`}>{inr(row.ret.amt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <dl className="space-y-1 border-t border-line px-5 py-4 text-sm">
            {[
              { name: "Set against this bill", amt: total(payments.filter((payment) => payment.mode === "return" && payment.returnBill === id).map((payment) => ({ amt: payment.amtPaid }))) },
              { name: "Paid off earlier bills", amt: total(creditBills) },
              { name: "Paid off the loan account", amt: total(creditLoans) },
              { name: "Paid off repair charges", amt: total(creditRepairs) },
              { name: "Kept for the customer (सावकारी)", amt: total(creditKept), href: creditKept[0] ? `/loans/taken/${creditKept[0].lend}` : undefined },
              ...creditRefund.map((row) => ({ name: `Paid back from the ${row.location === "vault" ? "vault" : "bank account"}`, amt: row.amt ?? 0 })),
            ].filter((row) => row.amt > 0).map((row) => (
              <div key={row.name} className="flex justify-between gap-4">
                <dt className="text-fg-2">{row.href ? <Link href={row.href} className={linkClass}>{row.name}</Link> : row.name}</dt>
                <dd className="text-fg tabular-nums">{inr(row.amt)}</dd>
              </div>
            ))}
          </dl>
        </Card>
      )}

      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-2">
        <Card title="Payments" hint={`${inr(b.paidAmt)} received in all`} flush>
          {payments.length === 0 ? (
            <p className="px-5 pb-5 text-sm text-fg-3">No payments yet.</p>
          ) : (
            <ul>
              {payments.map((payment) => (
                <li key={payment.id} className="flex items-center justify-between gap-4 border-t border-line px-5 py-3">
                  <div className="min-w-0">
                    {payment.mode === "bc" && payment.bc
                      ? <Link href={`/bc/${payment.bc}`} className={`text-sm ${linkClass}`}>From BC</Link>
                      : payment.mode === "lend" && heldOn
                        ? <Link href={`/loans/taken/${heldOn.lend}`} className={`text-sm ${linkClass}`}>From money held (सावकारी)</Link>
                        : payment.mode === "return"
                          ? payment.returnBill === id
                            ? <p className="text-sm text-fg">From returned pieces</p>
                            : <Link href={`/sales/${payment.returnBill}`} className={`text-sm ${linkClass}`}>From a piece returned later</Link>
                          : <p className="text-sm text-fg capitalize">{payment.mode?.replace("_", " ")}</p>}
                    <p className="text-[13px] text-fg-3">{dateTime(payment.date)}</p>
                  </div>
                  <span className="inline-flex shrink-0 items-center gap-1">
                    <span className="text-sm text-fg tabular-nums">{inr(payment.amtPaid)}</span>
                    {!cancelled && isCashMode(payment.mode ?? "") && mayCorrect(user.role, payment.date) && (
                      <Link href={`/sales/${id}/payment/${payment.id}`} aria-label="Change the date of this payment" title="Change the date of this payment" className={`-my-2 ${iconButtonClass} hover:text-fg`}>
                        <Pencil className="h-4 w-4" aria-hidden="true" />
                      </Link>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>

        {due > 0 && (
          <Card title="Receive payment">
            <ActionForm action={addSalePayment.bind(null, id)} submitLabel="Record payment">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field label="Amount (₹)" name="amt" type="number" step="0.01" min="0.01" max={due} required />
                <ModeField label="Received in" />
              </div>
              <DateField />
            </ActionForm>
          </Card>
        )}

        {due > 0 && (
          <Card
            title="Give the balance as discount"
            hint="For a balance the customer will not pay. It lowers the bill total; no cash is recorded. Record any part they do pay as a payment first."
          >
            <ActionForm action={discountSaleDue.bind(null, id)} submitLabel="Record discount" tone="secondary">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field label="Discount (₹)" name="amt" type="number" step="0.01" min="0.01" max={due} defaultValue={due} required />
                <Field label="Reason (optional)" name="reason" type="text" placeholder="e.g. Settled at 42,000" />
              </div>
            </ActionForm>
          </Card>
        )}

        {!cancelled && user.role === "owner" && (returnedFrom.length > 0 || tookBack.length > 0 || payments.some((payment) => payment.mode === "return")) && (
          <Card title="Cancel this bill">
            <p className="text-sm text-fg-2">
              This bill is tied to a returned piece, so it cannot be cancelled.
              {tookBack.length > 0 ? " Use Edit bill to take the return off." : " Edit the bill that took the piece back first."}
            </p>
          </Card>
        )}

        {!cancelled && user.role === "owner" && returnedFrom.length === 0 && tookBack.length === 0 && !payments.some((payment) => payment.mode === "return") && (
          <Card
            title="Cancel this bill"
            hint={`For a sale that was undone (to fix a mistake on the bill, use Edit bill). The bill is kept and marked cancelled, its pieces return to stock${cashReceived > 0 ? `, and the ${inr(cashReceived)} received is reversed in the cash ledger on the cancellation date` : ""}. Earlier days are not changed. Owner only; this cannot be undone.`}
          >
            <ActionForm action={cancelSale.bind(null, id)} submitLabel="Cancel bill" tone="danger">
              <Field label="Reason" name="reason" type="text" placeholder="e.g. Wrong piece billed" required />
              <DateField label="Cancelled on (today if left empty)" />
            </ActionForm>
          </Card>
        )}
      </div>
    </div>
  );
}
