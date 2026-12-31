import Link from "next/link";
import { notFound } from "next/navigation";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { entity } from "@/db/schema/entities";
import {
  bill,
  itemApproval,
  itemLabelChange,
  itemPurchased,
  itemSale,
  itemSaleBill,
  itemStock,
  itemType,
  itemWeightChange,
  langdiLedger,
  oldItem,
  saleReturn,
  supplierReturn,
  supplierReturnSettlement,
  supplierReturnUse,
} from "@/db/schema/sales";
import { correctWeight, creditSupplierReturn, meltItem, removeReturnSettlement, returnFromApproval, returnToSupplier, settleReturnInMetal, settleReturnInMoney, sendOnApproval, setHuid, settleSupplierReturn, settleSupplierReturnFine, undoSupplierReturn } from "@/app/actions/stock";
import { sendStockRepair } from "@/app/actions/repairs";
import { itemRepairing } from "@/db/schema/sales";
import { RemoveButton } from "@/components/controls";
import { Card, DateField, Field, Grams, PageHeader, Percent, Rupees, SelectField, Stats, StatusBadge } from "@/components/ui";
import { ActionForm } from "@/components/ActionForm";
import { getCurrentUser } from "@/lib/dal";
import { isUuid } from "@/lib/form";
import { dateOnly, dateTime, grams, inr, istDate, parseDbDate } from "@/lib/format";
import { BOOKS_OPENED, getCurrentRates } from "@/lib/ledger";
import { pieceCost, round2, round3 } from "@/lib/pricing";
import { billPosition, MILLIGRAM, PAISA } from "@/lib/purchase-calc";
import { billOpen } from "@/lib/purchase-bill";
import { STANDARD_PURITY, Standard } from "@/lib/standards";
import { inputClass, linkClass, stockStatus } from "@/lib/styles";

export default async function StockPiecePage({ params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  const { id } = await params;
  if (!isUuid(id)) notFound();

  const [piece] = await db
    .select({
      stock: itemStock,
      typeName: itemType.name,
      purchase: itemPurchased,
      billId: bill.id,
      billDate: bill.date,
      billStandard: bill.standard,
      billFinePure: bill.finePure,
      billRate: bill.rate,
      supplierName: entity.name,
      oldAmt: oldItem.amt,
      oldWeight: oldItem.weight,
    })
    .from(itemStock)
    .leftJoin(itemType, eq(itemStock.itemType, itemType.id))
    .leftJoin(itemPurchased, eq(itemStock.item, itemPurchased.id))
    .leftJoin(bill, eq(itemPurchased.bill, bill.id))
    .leftJoin(entity, eq(bill.supplier, entity.id))
    .leftJoin(oldItem, eq(itemStock.oldItemSource, oldItem.id))
    .where(eq(itemStock.id, id));
  if (!piece) notFound();

  const approvals = await db
    .select({ approval: itemApproval, holderName: entity.name })
    .from(itemApproval)
    .leftJoin(entity, eq(itemApproval.entity, entity.id))
    .where(eq(itemApproval.item, id))
    .orderBy(asc(itemApproval.dateOut));

  // A piece can be billed more than once if an earlier bill was cancelled.
  const sales = await db
    .select({
      billId: itemSaleBill.id, date: itemSaleBill.date, cancelledAt: itemSaleBill.cancelledAt, amt: itemSale.amt, soldWeight: itemSale.soldWeight, tagWeight: itemSale.tagWeight, soldLabel: itemSale.soldLabel, customerName: entity.name,
      returnedOn: saleReturn.date, returnCredit: saleReturn.amt, returnBill: saleReturn.againstBill,
    })
    .from(itemSale)
    .innerJoin(itemSaleBill, eq(itemSale.bill, itemSaleBill.id))
    .leftJoin(entity, eq(itemSaleBill.customer, entity.id))
    .leftJoin(saleReturn, eq(saleReturn.line, itemSale.id))
    .where(eq(itemSale.item, id))
    .orderBy(asc(itemSaleBill.createdAt));

  const weightChanges = await db.select().from(itemWeightChange).where(eq(itemWeightChange.item, id)).orderBy(asc(itemWeightChange.createdAt));

  const labelChanges = await db.select().from(itemLabelChange).where(eq(itemLabelChange.item, id));

  const [ret] = await db.select().from(supplierReturn).where(eq(supplierReturn.item, id));
  const [settlement] = ret
    ? await db
        .select({ settled: sql<number>`coalesce(sum(${supplierReturnSettlement.amt}), 0)`.mapWith(Number) })
        .from(supplierReturnSettlement)
        .where(eq(supplierReturnSettlement.supplierReturn, ret.id))
    : [];
  const supplierRet = ret ? { ret, settled: settlement?.settled ?? 0 } : undefined;
  // A return counted in grams comes off later bills; an older one, valued in rupees, is settled here.
  const byGrams = ret?.netWeight != null;
  const uses = byGrams
    ? await db
        .select({ use: supplierReturnUse, billId: bill.id, billDate: bill.date })
        .from(supplierReturnUse)
        .leftJoin(bill, eq(supplierReturnUse.bill, bill.id))
        .where(eq(supplierReturnUse.supplierReturn, ret.id))
        .orderBy(asc(supplierReturnUse.createdAt))
    : [];
  const fineLeft = round3((ret?.fine ?? 0) - uses.reduce((sum, row) => sum + row.use.fine, 0));
  const labourLeft = Math.max(0, round2((ret?.labour ?? 0) - uses.reduce((sum, row) => sum + row.use.labour, 0)));
  // Money or metal can be taken while fine is to come, or labour the supplier agreed to give back.
  const toSettle = fineLeft > MILLIGRAM || Boolean(ret?.labourBack && labourLeft > PAISA);
  const canUndo = user.role === "owner" && piece.stock.status === "returned_to_supplier" && ret && uses.length === 0 && !(settlement?.settled);

  // The supplier's unpaid bills, which a return can be credited against: those with rupees due
  // (on a bill with no rate yet, only its making and extra charges are in rupees).
  const openBills = ret && !byGrams
    ? (await db
        .select({ id: bill.id, date: bill.date, billAmt: bill.billAmt, paidAmt: bill.paidAmt, rate: bill.rate, fine: bill.fine, labour: bill.labour, finePaid: bill.finePaid, adjustment: bill.adjustment, standard: bill.standard, finePure: bill.finePure, billLabour: bill.billLabour, gstPct: bill.gstPct })
        .from(bill)
        .where(and(eq(bill.supplier, ret.supplier), billOpen))
        .orderBy(asc(bill.date)))
        .map((open) => ({ ...open, rupeesDue: billPosition(open).rupeesDue }))
        .filter((open) => open.rupeesDue > 0.005)
    : [];

  const [melt] = piece.stock.langdiEntry
    ? await db.select().from(langdiLedger).where(eq(langdiLedger.id, piece.stock.langdiEntry))
    : [];

  const holders = await db
    .select({ id: entity.id, name: entity.name, type: entity.type })
    .from(entity)
    .where(inArray(entity.type, ["customer", "staff", "supplier"]))
    .orderBy(asc(entity.name));

  const s = piece.stock;
  const status = stockStatus[s.status ?? ""];
  const openApproval = approvals.find((a) => !a.approval.dateBack);
  const [openRepair] = await db.select({ id: itemRepairing.id, desc: itemRepairing.desc }).from(itemRepairing)
    .where(and(eq(itemRepairing.item, id), eq(itemRepairing.status, "sent for repair")));

  // How the bill counted its fine: pure grams, or for an older bill grams of its standard.
  const purity = piece.billFinePure ? 100 : STANDARD_PURITY[(piece.billStandard ?? "995") as Standard] ?? 99.5;
  const returnDue = supplierRet ? round2((supplierRet.ret.amt ?? 0) - supplierRet.settled) : 0;

  // What the piece cost the shop, and what the same metal and charges come to at today's rate.
  // Opening stock has no bill, so it is valued at the rate of the evening the books were opened.
  const opening = Boolean(piece.purchase) && !piece.billId;
  const metal = s.metal === "Silver" ? "Silver" : "Gold";
  const costParts = {
    netWeight: s.netWeight ?? 0,
    melting: s.melting ?? 0,
    wastage: piece.purchase?.wastage ?? 0,
    making: piece.purchase?.making ?? 0,
    extraCharges: piece.purchase?.extraCharges ?? 0,
  };
  // Its cost when bought is on the weight bought, whatever it weighs since.
  const boughtParts = { ...costParts, netWeight: piece.purchase?.netWeight || piece.purchase?.grossWeight || costParts.netWeight };
  const [ratesNow, ratesOpened] = await Promise.all([getCurrentRates(), opening ? getCurrentRates(BOOKS_OPENED) : undefined]);
  const rateNow = ratesNow[metal];
  const rateOpened = ratesOpened?.[metal] ?? null;
  const rateLink = (day: string) => <Link href="/dashboard" className={linkClass}>enter the {metal.toLowerCase()} rate for {dateOnly(day)}</Link>;

  let costThen: number | null = null;
  let costThenNote: React.ReactNode = null;
  if (piece.billId && piece.purchase) {
    costThen = piece.purchase.amt ?? 0;
    const { fine } = pieceCost(boughtParts, piece.billRate ?? 0, purity);
    costThenNote = `${grams(fine)} fine${piece.billFinePure ? "" : ` of ${piece.billStandard ?? "995"}`} at ${inr(piece.billRate)}/g of ${piece.billStandard ?? "995"} on ${dateOnly(piece.billDate)}`;
  } else if (opening) {
    if (rateOpened) {
      costThen = pieceCost(boughtParts, rateOpened.rate).amt;
      costThenNote = `Opening stock, at the ${dateOnly(rateOpened.date)} rate of ${inr(rateOpened.rate)}/g`;
    } else {
      costThenNote = <>Opening stock: {rateLink(BOOKS_OPENED)} on the dashboard</>;
    }
  } else if (piece.oldAmt != null) {
    costThen = piece.oldAmt;
    costThenNote = `Old metal it was made from, ${grams(piece.oldWeight)} taken in`;
  }

  const inShop = s.status === "stock" || s.status === "on_approval" || s.status === "in_repair";
  const now = rateNow ? pieceCost(costParts, rateNow.rate) : null;
  const making = round2(costParts.netWeight * costParts.making + costParts.extraCharges);
  const costNowNote = rateNow && now
    ? `${grams(now.fine)} fine at ${inr(rateNow.rate)}/g${making > 0 ? ` + ${inr(making)} making` : ""}${rateNow.isToday ? "" : ` (rate of ${dateOnly(rateNow.date)}; today's is not entered)`}`
    : <>No rate yet: {rateLink(istDate())} on the dashboard</>;
  const change = costThen != null && now ? round2(now.amt - costThen) : null;

  const costStats = [
    { name: "Cost when bought", value: costThen == null ? "Not known" : inr(costThen), note: costThenNote },
    ...(inShop ? [{ name: "Cost at today's rate", value: now ? inr(now.amt) : "-", note: costNowNote }] : []),
    ...(inShop && change != null
      ? [{ name: "Change", value: `${change >= 0 ? "+" : "−"} ${inr(Math.abs(change))}`, tone: change >= 0 ? ("ok" as const) : ("bad" as const) }]
      : []),
  ];

  const timeline: { when: string | null; text: React.ReactNode }[] = [];
  // A piece already in the shop when the books were opened has a purchased item but no bill behind it.
  if (opening) {
    timeline.push({ when: s.date, text: "In stock when the books were opened" });
  } else if (piece.purchase) {
    timeline.push({
      when: piece.billDate,
      text: <>Bought from {piece.supplierName ?? "supplier"} for {inr(piece.purchase.amt)} (<Link href={`/purchases/${piece.billId}`} className={linkClass}>bill</Link>)</>,
    });
  } else {
    timeline.push({ when: s.date, text: "Added to stock as a refurbished old item" });
  }
  for (const { approval, holderName } of approvals) {
    timeline.push({ when: approval.dateOut, text: `Sent on approval to ${holderName ?? "unknown"}${approval.note ? ` (${approval.note})` : ""}` });
    if (approval.dateBack) {
      timeline.push({ when: approval.dateBack, text: approval.outcome === "sold" ? "Approval ended in a sale" : "Came back from approval" });
    }
  }
  for (const sale of sales) {
    timeline.push({
      when: sale.date,
      text: (
        <>
          Sold {sale.soldLabel != null && <>as #{sale.soldLabel} </>}to {sale.customerName ?? "customer"} for {inr(sale.amt)}
          {sale.soldWeight != null && <> at {grams(sale.soldWeight)} on the scale (tag {grams(sale.tagWeight ?? s.netWeight)})</>}
          {" "}(<Link href={`/sales/${sale.billId}`} className={linkClass}>bill</Link>)
        </>
      ),
    });
    if (sale.cancelledAt) {
      timeline.push({ when: sale.cancelledAt, text: "That sale bill was cancelled; the piece came back into stock" });
    }
    if (sale.returnBill) {
      const weighed = weightChanges.find((change) => change.againstBill === sale.returnBill);
      const relabelled = labelChanges.find((change) => change.againstBill === sale.returnBill);
      timeline.push({
        when: sale.returnedOn,
        text: <>Brought back by {sale.customerName ?? "the customer"} for a credit of {inr(sale.returnCredit)}; back in stock{weighed && <> at {grams(weighed.newNet)}, weighed again (was {grams(weighed.oldNet)})</>}{relabelled && <>; relabelled from #{relabelled.oldLabel} to #{relabelled.newLabel}</>} (<Link href={`/sales/${sale.returnBill}`} className={linkClass}>bill</Link>)</>,
      });
    }
  }
  for (const change of weightChanges.filter((row) => !row.againstBill)) {
    timeline.push({ when: change.date, text: `Weight corrected from ${grams(change.oldNet)} to ${grams(change.newNet)}${change.reason ? ` (${change.reason})` : ""}` });
  }
  if (supplierRet) {
    timeline.push({
      when: supplierRet.ret.date,
      text: byGrams
        ? `Returned to supplier: ${grams(supplierRet.ret.netWeight)}, ${grams(supplierRet.ret.fine)} fine`
        : `Returned to supplier at ${inr(supplierRet.ret.amt)} / ${grams(supplierRet.ret.fine)} fine`,
    });
  }
  if (melt) {
    timeline.push({ when: melt.date, text: `Melted into langdi: ${grams(melt.weight)} at about ${melt.estPurity}% purity` });
  }

  // By time, as corrections fall between sales and returns.
  if (weightChanges.length > 0) timeline.sort((a, b) => (a.when && b.when ? parseDbDate(a.when).getTime() - parseDbDate(b.when).getTime() : 0));

  return (
    <div className="space-y-6">
      <PageHeader
        back={{ href: "/inventory", label: "Inventory" }}
        title={<>{piece.typeName ?? "Piece"} #{s.label ?? "-"}{status && <StatusBadge tone={status.tone}>{status.label}</StatusBadge>}</>}
        subtitle={opening ? "Opening stock" : piece.purchase ? `Bought from ${piece.supplierName ?? "a supplier"}` : "Refurbished from old metal"}
      />

      <Stats items={[
        { name: "Metal", value: s.metal ?? "-" },
        { name: "Gross weight", value: grams(s.grossWeight) },
        { name: "Net weight", value: grams(s.netWeight) },
        { name: "Melting", value: `${s.melting ?? 0}%` },
        { name: "HUID", value: s.huid ?? "-" },
      ]} />

      <Stats items={costStats} />

      <Card title="History">
        <ol>
          {timeline.map((event, index) => (
            <li
              key={index}
              className="relative pb-5 pl-6 before:absolute before:top-[0.45rem] before:left-0 before:h-2 before:w-2 before:rounded-full before:bg-fg-4 after:absolute after:top-5 after:bottom-0 after:left-[3.5px] after:w-px after:bg-line last:pb-0 last:after:hidden"
            >
              <p className="text-sm text-fg">{event.text}</p>
              <p className="text-[13px] text-fg-3">{dateTime(event.when)}</p>
            </li>
          ))}
        </ol>
      </Card>

      {/* Whatever the piece's status: hallmarking often comes back after the piece was labelled, or even sold. */}
      <Card title="HUID" hint="The 6-character hallmark code stamped on the piece. Leave empty and save to remove it." className="max-w-md">
        <ActionForm key={s.huid ?? ""} action={setHuid.bind(null, id)} submitLabel={s.huid ? "Change HUID" : "Save HUID"} tone="secondary">
          <Field label="HUID" name="huid" type="text" defaultValue={s.huid ?? ""} maxLength={6} autoCapitalize="characters" autoComplete="off" spellCheck={false} />
        </ActionForm>
      </Card>

      {user.role === "owner" && s.status === "stock" && (
        <Card title="Correct weight" hint="When the piece weighs other than its tag, as when a kadi was lost or replaced. It keeps its label, and bills already made on it do not change." className="max-w-md">
          <ActionForm key={s.netWeight ?? 0} action={correctWeight.bind(null, id)} submitLabel="Save weight" tone="secondary">
            <Grams label="Net weight now (g)" name="weight" defaultValue={s.netWeight ?? undefined} required />
            <Field label="Reason" name="reason" type="text" required />
          </ActionForm>
        </Card>
      )}

      {s.status === "stock" && (
        <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-3">
          <Card title="Send on approval" hint="The piece leaves the shop unsold.">
            <ActionForm action={sendOnApproval.bind(null, id)} submitLabel="Send out">
              <SelectField
                label="Taken by"
                name="entity"
                defaultValue=""
                options={[{ value: "", label: "Select..." }, ...holders.map((holder) => ({ value: holder.id, label: `${holder.name} (${holder.type})` }))]}
              />
              <div className="space-y-2">
                <Field label="Or a new customer" name="newName" type="text" placeholder="Name" />
                <input name="newContact" type="tel" placeholder="Contact number (optional)" aria-label="New customer contact number" className={inputClass} />
              </div>
              <Field label="Note (optional)" name="note" type="text" />
              <DateField />
            </ActionForm>
          </Card>

          {piece.purchase && opening && (
            <Card title="Return to supplier" hint="This piece was in the shop before the books were opened, so there is no bill for it. The supplier then owes its fine, weight × (melting + wastage), which comes off their next bill.">
              <ActionForm action={returnToSupplier.bind(null, id)} submitLabel="Return piece">
                <SelectField
                  label="Supplier taking it back"
                  name="supplier"
                  defaultValue=""
                  options={[{ value: "", label: "Select..." }, ...holders.filter((holder) => holder.type === "supplier").map((holder) => ({ value: holder.id, label: holder.name ?? "Supplier" }))]}
                />
                <Grams label="Weight taken back (g)" name="weight" defaultValue={s.netWeight ?? undefined} required />
                <div className="grid grid-cols-2 gap-4">
                  <Percent label="Melting (%)" name="melting" min="0.001" defaultValue={s.melting ?? undefined} required />
                  <Percent label="Wastage (%)" name="wastage" min="0" defaultValue={piece.purchase.wastage ?? 0} required />
                </div>
                <p className="text-[13px] text-fg-3">Filled from the opening stock figures. Change them to what the supplier has agreed.</p>
                <div className="grid grid-cols-2 gap-4">
                  <Field label="Making (₹/g)" name="making" type="number" step="0.01" min="0" />
                  <Field label="Extra charges (₹)" name="extraCharges" type="number" step="0.01" min="0" />
                </div>
                <p className="text-[13px] text-fg-3">Only if the supplier gives these back; otherwise leave empty.</p>
                <DateField />
              </ActionForm>
            </Card>
          )}

          {piece.purchase && !opening && (
            <Card title="Return to supplier" hint="For a defective piece. The supplier then owes its fine, weight × (melting + wastage), which comes off their next bill. The purchase bill stays as it is.">
              <ActionForm action={returnToSupplier.bind(null, id)} submitLabel="Return piece">
                <Grams label="Weight taken back (g)" name="weight" defaultValue={(piece.purchase.netWeight || piece.purchase.grossWeight) ?? undefined} required />
                <p className="text-[13px] text-fg-3">Melting {piece.purchase.melting ?? 0}% + wastage {piece.purchase.wastage ?? 0}%, as billed.</p>
                <label className="flex items-start gap-2 text-sm text-fg">
                  <input type="checkbox" name="labourBack" className="mt-0.5 h-4 w-4 accent-current" />
                  Supplier also gives back its making and extra charges ({inr(round2((piece.purchase.making ?? 0) * (piece.purchase.netWeight || piece.purchase.grossWeight || 0) + (piece.purchase.extraCharges ?? 0)))})
                </label>
                <DateField />
              </ActionForm>
            </Card>
          )}

          <Card title="Send for repair" hint="The piece stays in stock but cannot be sold until it is back.">
            <ActionForm action={sendStockRepair.bind(null, id)} submitLabel="Send out">
              <Field label="What to repair" name="desc" type="text" required />
              <SelectField
                label="Karigar"
                name="entity"
                defaultValue=""
                options={[{ value: "", label: "Select..." }, ...holders.filter((holder) => holder.type === "supplier").map((holder) => ({ value: holder.id, label: holder.name ?? "Supplier" }))]}
              />
              <Field label="Or a new karigar" name="newName" type="text" placeholder="Name" />
              <DateField />
            </ActionForm>
          </Card>

          <Card title="Melt" hint="The piece becomes langdi. This cannot be undone.">
            <ActionForm action={meltItem.bind(null, id)} submitLabel="Melt piece" tone="danger">
              <Grams label="Melted weight (g)" name="weight" defaultValue={s.netWeight ?? undefined} required />
              <Percent label="Estimated purity (%)" name="estPurity" min="0.001" defaultValue={s.melting ?? undefined} required />
              <DateField />
            </ActionForm>
          </Card>
        </div>
      )}

      {s.status === "in_repair" && openRepair && (
        <Card title="Out for repair">
          <p className="text-sm text-fg-2">
            {openRepair.desc}. <Link href={`/repairs/${openRepair.id}`} className={linkClass}>Open the repair</Link> to take it back.
          </p>
        </Card>
      )}

      {s.status === "on_approval" && (
        <Card
          title="Out on approval"
          hint={
            <>
              With {openApproval?.holderName ?? "unknown"} since {dateTime(openApproval?.approval.dateOut)}.
              If they buy it, add it to a <Link href="/sales/new" className={linkClass}>new sale</Link>.
            </>
          }
        >
          <ActionForm action={returnFromApproval.bind(null, id)} submitLabel="Piece came back">
            <DateField label="Came back on (today if left empty)" />
          </ActionForm>
        </Card>
      )}

      {supplierRet && byGrams && (
        <Card
          title="Supplier return"
          hint={`${grams(supplierRet.ret.fine)} fine owed by the supplier · ${grams(fineLeft)} still to come`}
        >
          <p className="text-sm text-fg-2">
            {grams(supplierRet.ret.netWeight)} at {supplierRet.ret.melting ?? 0}% melting + {supplierRet.ret.wastage ?? 0}% wastage.
            {" "}Making and extra of {inr(supplierRet.ret.labour)}: {supplierRet.ret.labourBack ? "the supplier gives them back." : "not given back (can be changed on the next bill)."}
          </p>
          {uses.length > 0 && (
            <ul className="mt-3 space-y-2 text-sm text-fg-2">
              {uses.map(({ use, billId, billDate }) => (
                <li key={use.id} className="flex flex-wrap items-center justify-between gap-2">
                  {billId ? (
                    <span>
                      {grams(use.fine)} fine{use.labour > 0 ? ` and ${inr(use.labour)}` : ""} off the <Link href={`/purchases/${billId}`} className={linkClass}>bill of {dateOnly(billDate)}</Link>
                    </span>
                  ) : (
                    <>
                      <span>
                        {dateTime(use.date)}: {use.mode === "metal"
                          ? `${grams(use.metalWeight)} of ${use.standard} handed back${use.amt ? ` and ${inr(use.amt)} of making and extra` : ""}`
                          : `${inr(use.amt)} received (${use.mode}) for ${[use.fine > 0 ? `${grams(use.fine)} fine` : null, use.labour > 0 ? "making and extra" : null].filter(Boolean).join(" and ")}`}
                      </span>
                      {user.role === "owner" && <RemoveButton action={removeReturnSettlement.bind(null, use.id)} label="Remove this settlement" />}
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}

          {toSettle && (
            <div className="mt-6 border-t border-line pt-4">
              <p className="mb-4 text-[13px] text-fg-3">It comes off their next bill by itself. Use these only if they settle without one.</p>
              <div className="grid grid-cols-1 items-start gap-x-8 gap-y-6 lg:grid-cols-2">
                {fineLeft > MILLIGRAM && (
                  <div>
                    <h3 className="mb-3 text-sm font-semibold text-fg">Fine handed back</h3>
                    <ActionForm action={settleReturnInMetal.bind(null, supplierRet.ret.id)} submitLabel="Record fine">
                      <Grams label="Weight received (g)" name="weight" required />
                      <SelectField label="Standard" name="standard" options={["995", "999"]} />
                      {labourLeft > PAISA && (
                        <>
                          <Rupees label="Making and extra paid with it (₹, optional)" name="labour" max={labourLeft} />
                          <SelectField label="Paid into" name="mode" options={[{ value: "cash", label: "Cash (Vault)" }, { value: "online", label: "Online (Bank)" }]} />
                        </>
                      )}
                      <DateField />
                    </ActionForm>
                  </div>
                )}
                <div>
                  <h3 className="mb-3 text-sm font-semibold text-fg">Money received</h3>
                  <ActionForm action={settleReturnInMoney.bind(null, supplierRet.ret.id)} submitLabel="Record money">
                    {fineLeft > MILLIGRAM && (
                      <>
                        <Field label="Fine they are paying for (g)" name="fine" type="number" step="0.001" min="0" max={fineLeft} defaultValue={fineLeft} />
                        <Rupees label="Money for that fine (₹)" name="amt" />
                      </>
                    )}
                    {labourLeft > PAISA && <Rupees label="Money for making and extra (₹, optional)" name="labour" max={labourLeft} />}
                    <SelectField label="Received in" name="mode" options={[{ value: "cash", label: "Cash (Vault)" }, { value: "online", label: "Online (Bank)" }]} />
                    <DateField />
                  </ActionForm>
                </div>
              </div>
            </div>
          )}
        </Card>
      )}

      {supplierRet && !byGrams && (
        <Card
          title="Supplier return"
          hint={`Value ${inr(supplierRet.ret.amt)} · settled ${inr(supplierRet.settled)} · still owed by supplier ${inr(returnDue)}`}
        >
          {returnDue <= 0 ? (
            <p className="text-sm text-fg-3">This return is fully settled.</p>
          ) : (
            <div className="grid grid-cols-1 gap-x-8 gap-y-6 lg:grid-cols-3">
              <div>
                <h3 className="mb-3 text-sm font-semibold text-fg">Money received</h3>
                <ActionForm action={settleSupplierReturn.bind(null, supplierRet.ret.id)} submitLabel="Record money">
                  <Rupees label="Amount (₹)" name="amt" max={returnDue} required />
                  <SelectField label="Received in" name="mode" options={[{ value: "cash", label: "Cash (Vault)" }, { value: "online", label: "Online (Bank)" }]} />
                  <DateField />
                </ActionForm>
              </div>
              <div>
                <h3 className="mb-3 text-sm font-semibold text-fg">Received in fine</h3>
                <ActionForm action={settleSupplierReturnFine.bind(null, supplierRet.ret.id)} submitLabel="Record fine">
                  <Grams label="Fine weight (g)" name="weight" required />
                  <SelectField label="Standard" name="standard" options={["995", "999"]} />
                  <DateField />
                </ActionForm>
              </div>
              {openBills.length > 0 && (
                <div>
                  <h3 className="mb-3 text-sm font-semibold text-fg">Credit against an unpaid bill</h3>
                  <ActionForm action={creditSupplierReturn.bind(null, supplierRet.ret.id)} submitLabel="Apply credit">
                    <SelectField
                      label="Bill"
                      name="bill"
                      options={openBills.map((open) => ({
                        value: open.id,
                        label: `${dateTime(open.date)} · ${inr(open.rupeesDue)} due in rupees`,
                      }))}
                    />
                    <Rupees label="Amount (₹)" name="amt" max={returnDue} required />
                    <DateField />
                  </ActionForm>
                </div>
              )}
            </div>
          )}
        </Card>
      )}

      {canUndo && (
        <Card title="Undo the return" hint="For a return recorded by mistake: the piece goes back into stock under the same label." className="max-w-md">
          <ActionForm action={undoSupplierReturn.bind(null, ret.id)} submitLabel="Undo return" tone="secondary">
            <Field label="Reason" name="reason" type="text" required />
          </ActionForm>
        </Card>
      )}
    </div>
  );
}
