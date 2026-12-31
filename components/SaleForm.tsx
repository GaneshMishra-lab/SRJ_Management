"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Plus, Trash2 } from "lucide-react";
import { createSale, editSale } from "@/app/actions/sales";
import { GST_PCT, makingPctFor, priceSaleLine, purityRate, round2, round3 } from "@/lib/pricing";
import { dateOnly, grams, inr, istDate } from "@/lib/format";
import { Card, Field, Notice, SelectField, SummaryRow } from "@/components/ui";
import { NumField } from "@/components/controls";
import { PieceSearch } from "@/components/PieceSearch";
import { SearchPicker } from "@/components/SearchPicker";
import { useReportBillFilled } from "@/components/BillDateForm";
import type { BillDetails } from "@/lib/bill-details";
import { DraftBanner, useBillDraft } from "@/components/BillDraft";
import { btn, iconButtonClass, labelClass, linkClass } from "@/lib/styles";

type Customer = { id: string; name: string | null; type: string | null; address?: string | null; gstin?: string | null; pan?: string | null };
type Piece = {
  id: string;
  label: number | null;
  typeName: string | null;
  metal: string | null;
  netWeight: number | null;
  melting: number | null;
  status: string | null;
  grossWeight?: number | null;
  huid?: string | null;
};
// weight: what the piece weighs at the sale when not its tag weight; left out, the tag's.
type Line = { stockId: string; rate: number; makingPct: number; weight?: number | null };
// Loose metal (mani) on hand: one choice per type and melting, sold by weight.
type Loose = {
  itemTypeId: string;
  typeName: string | null;
  metal: string | null;
  piecesPerGram: number | null;
  counted: boolean; // kept by piece count as well as weight (phuli, nath)
  melting: number;
  wastage: number; // the lot's purchase terms; together with type and melting they name the lot
  making: number;
  weight: number;
  pieces: number;
};
type LooseLine = { itemTypeId: string; melting: number; wastage: number; making: number; weight: number; pieces: number | null; rate: number; makingPct: number };
const looseKey = (row: { itemTypeId: string; melting: number; wastage: number; making: number }) => `${row.itemTypeId}|${row.melting}|${row.wastage}|${row.making}`;
// A lot is named by its terms: "76% · wastage 4% · making ₹300/g".
const lotTerms = (row: { melting: number; wastage: number; making: number }) =>
  [`${row.melting}%`, row.wastage ? `wastage ${row.wastage}%` : null, row.making ? `making ₹${row.making}/g` : null].filter(Boolean).join(" · ");
const inStock = (row: Loose) => `${row.counted ? `${row.pieces} pcs · ` : ""}${grams(row.weight)} in stock`;
type OldGold = { metal: string; weight: number; melting: number; amt: number };
// A misc item in hand (a stone, say), and one sold on the bill: quantity × unit price, no GST.
type Misc = { id: string; name: string; unit: string | null; inHand: number };
type MiscLine = { itemId: string; qty: number; unitPrice: number };
// A bill opened for correction, as it was entered: the form starts from it.
export type SaleEdit = {
  id: string;
  initial: {
    customerId: string;
    orderId: string;
    lines: Line[];
    looseLines: LooseLine[];
    misc: MiscLine[];
    oldGold: OldGold[];
    bcUse: Record<string, number>;
    fromLend: number;
    discount: number;
    gst: boolean; // the bill carries GST
    paidAmt: number; // paid along with the bill
    mode: string;
    day: string;
    time: string;
    paymentDate: string;
    laterPaid: number; // received on the bill afterwards; it stays as it is
    returns: { lineId: string; amt: number; weight: number | null }[];
    returnExcess: ExcessTo;
  };
};
type ReadyOrder = {
  id: string;
  customerId: string | null;
  name: string | null;
  stockIds: string[];
  advance: number;
  bookedRate: number | null;
};
// A customer's BC: a matured one has a balance to spend on the bill; a running one is only shown.
type Bc = {
  id: string;
  customerId: string;
  cardNo: string | null;
  balance: number;
  matured: boolean;
  maturesOn: string;
  monthsPaid: number;
  months: number;
};
// An amount per customer: money the shop holds for them, or what they already owe.
type PerCustomer = { customerId: string; amt: number };
// A line of the customer's earlier bill that can be brought back: what was paid for it is the most
// that can be given back, and what is still owed on its bill is cleared by the credit first.
type ReturnLine = {
  lineId: string;
  billId: string;
  billDay: string;
  customerId: string;
  name: string;
  metal: string | null;
  weight: number;
  stockId: string | null; // a labelled piece, weighed again as it comes back; null for a loose line
  tagWeight: number | null; // the piece's weight in stock, on its tag
  melting: number;
  paid: number;
  gst: number;
  amt: number;
  billDue: number;
};
type ExcessTo = "lend" | "cash" | "online";

// The line's final price (with GST on a GST bill). It shows what the rate and making % come to;
// typing a price instead works the making % out from it, so an agreed price can be entered as it is.
function FinalPriceField({ netWeight, rate, amt, gstPct, onMakingPct }: {
  netWeight: number;
  rate: number;
  amt: number;
  gstPct: number | null;
  onMakingPct: (pct: number) => void;
}) {
  // What is being typed; null when not typing, and the field shows the line's own amount.
  const [draft, setDraft] = useState<string | null>(null);
  const typed = draft === null ? null : Number(draft);
  const floor = priceSaleLine({ netWeight, rate, makingPct: 0 }, gstPct).amt;
  const tooLow = typed !== null && typed > 0 && netWeight > 0 && makingPctFor({ netWeight, rate }, typed, gstPct) === null;
  return (
    <Field
      label={gstPct ? "Final price with GST (₹)" : "Final price (₹)"}
      type="number"
      step="0.01"
      min="0"
      value={draft ?? (amt || "")}
      onFocus={() => setDraft(amt ? String(amt) : "")}
      onBlur={() => setDraft(null)}
      onChange={(e) => {
        setDraft(e.target.value);
        const pct = makingPctFor({ netWeight, rate }, Number(e.target.value), gstPct);
        if (pct !== null) onMakingPct(pct);
      }}
      placeholder="Works out making %"
      hint={
        tooLow ? <span className="text-bad">Below {gstPct ? "metal + GST" : "the metal value"} ({inr(floor)}), so making cannot be worked out.</span>
          : !(netWeight > 0) ? "Enter the weight first."
          // Making % is kept to 3 decimals, so a large piece can land a few paise away.
          : typed !== null && typed > 0 && Math.abs(typed - amt) >= 0.005 ? `Comes to ${inr(amt)}; take the paise off as discount.`
          : undefined
      }
    />
  );
}

export function SaleForm({
  customers,
  pieces,
  loose = [],
  misc = [],
  rates,
  orders,
  bcs = [],
  held = [],
  udhari = [],
  returnable = [],
  returnDays = 90,
  date,
  edit,
  onSaved,
  onCancel,
}: {
  customers: Customer[];
  pieces: Piece[];
  loose?: Loose[];
  misc?: Misc[];
  rates: { Gold: number | null; Silver: number | null };
  orders: ReadyOrder[];
  bcs?: Bc[];
  held?: PerCustomer[]; // on the customer's सावकारी account, which the bill can be paid out of
  udhari?: PerCustomer[]; // earlier bills, loan and repairs, which a payment beyond this bill goes to
  returnable?: ReturnLine[]; // lines of earlier bills that can be brought back against this one
  returnDays?: number; // how many days after a bill its pieces can be brought back
  // The bill's own day (YYYY-MM-DD) when the sale is entered later; today if left out.
  date?: string;
  // Given when an existing bill is being corrected (owner only).
  edit?: SaleEdit;
  // Given when the form is shown inside another screen (the day book's popup), which then
  // decides what happens next. Left out, a saved bill opens and Cancel goes back a page.
  onSaved?: () => void;
  onCancel?: () => void;
}) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = edit?.initial;
  const [customerId, setCustomerId] = useState(start?.customerId ?? "");
  const [newCustomerName, setNewCustomerName] = useState("");
  const [newCustomerContact, setNewCustomerContact] = useState("");
  const isNewCustomer = customerId === "new";
  // Printed on the bill and kept on the customer. Only what is typed here; the rest shows from the
  // customer's record.
  const [billDetails, setBillDetails] = useState<BillDetails>({});
  const onRecord = customers.find((c) => c.id === customerId);
  const detail = (field: keyof BillDetails) => ({
    value: billDetails[field] ?? onRecord?.[field] ?? "",
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setBillDetails({ ...billDetails, [field]: e.target.value }),
  });

  const [lines, setLines] = useState<Line[]>(start?.lines ?? []);
  const [looseLines, setLooseLines] = useState<LooseLine[]>(start?.looseLines ?? []);
  const [orderId, setOrderId] = useState(start?.orderId ?? "");
  const [oldGold, setOldGold] = useState<OldGold[]>(start?.oldGold ?? []);
  const [miscLines, setMiscLines] = useState<MiscLine[]>(start?.misc ?? []);
  const [bcUse, setBcUse] = useState<Record<string, number>>(start?.bcUse ?? {});
  // Money held for the customer spent on the bill; null means as much as the bill can take.
  const [lendUse, setLendUse] = useState<number | null>(start ? start.fromLend : null);
  // Lines brought back and the credit given for each, by line.
  const [returnUse, setReturnUse] = useState<Record<string, number>>(
    Object.fromEntries((start?.returns ?? []).map((row) => [row.lineId, row.amt])),
  );
  // What each piece brought back weighs now, by line; until typed, what it was billed at.
  const [returnWeight, setReturnWeight] = useState<Record<string, number>>(
    Object.fromEntries((start?.returns ?? []).flatMap((row) => (row.weight == null ? [] : [[row.lineId, row.weight]]))),
  );
  const [returnExcess, setReturnExcess] = useState<ExcessTo>(start?.returnExcess ?? "lend");
  const [discount, setDiscount] = useState(start?.discount ?? 0);
  // Whether the bill carries GST: off unless ticked, like a purchase bill.
  const [gst, setGst] = useState(start?.gst ?? false);
  const gstPct = gst ? GST_PCT : null;
  const [paidAmt, setPaidAmt] = useState(start?.paidAmt ?? 0);
  const [mode, setMode] = useState(start?.mode ?? "cash");
  // For a bill entered later: the day its money goes into the cash book, if not the bill's own day.
  const [paymentDate, setPaymentDate] = useState(start?.paymentDate ?? "");
  // Hidden until asked for, so it is not taken for the bill's own date.
  const [laterPayment, setLaterPayment] = useState(Boolean(start?.paymentDate));
  // The time of the sale on the bill's day. Empty means the time now.
  const [billTime, setBillTime] = useState(start?.time ?? "");
  // A corrected bill can be moved to another day; a new one takes the day it is entered on.
  const [billDay, setBillDay] = useState(start?.day ?? "");
  const [reason, setReason] = useState("");
  // Lets the page's date picker warn before a date change wipes what has been entered.
  useReportBillFilled(
    !edit &&
      Boolean(
        customerId || newCustomerName.trim() || orderId || lines.length || looseLines.length || oldGold.length ||
          miscLines.length || Object.keys(bcUse).length || Object.keys(returnUse).length || discount || paidAmt,
      ),
  );

  const dayShown = edit ? billDay : date;
  const laterPaid = start?.laterPaid ?? 0;

  // A new bill left half-way is kept in this browser and offered back next time (not for an edit).
  // It is priced at its own day's rates, so it is continued only on that day.
  const draftDay = date ?? istDate();
  const kept = {
    day: draftDay, customerId, newCustomerName, newCustomerContact, billDetails, lines, looseLines, orderId, oldGold, miscLines,
    bcUse, returnUse, returnWeight, returnExcess, discount, gst, paidAmt, mode, paymentDate, laterPayment, billTime,
  };
  const draft = useBillDraft("sale", kept, {
    enabled: !edit,
    empty: !(customerId || newCustomerName.trim() || orderId || lines.length || looseLines.length || oldGold.length ||
      miscLines.length || Object.keys(bcUse).length || Object.keys(returnUse).length || discount || paidAmt),
  });
  // Fills the form from the draft. What is gone since (a piece sold, a customer removed) is left out.
  const [draftDropped, setDraftDropped] = useState<string[]>([]);
  const continueDraft = () => {
    if (!draft.offer) return;
    const d = draft.offer.data;
    const dropped: string[] = [];
    const keep = <T,>(rows: T[], ok: (row: T) => boolean, what: string) => {
      const kept = rows.filter(ok);
      if (kept.length < rows.length) dropped.push(`${rows.length - kept.length} ${what}`);
      return kept;
    };
    const customerOk = !d.customerId || d.customerId === "new" || customers.some((c) => c.id === d.customerId);
    if (!customerOk) dropped.push("the customer");
    const orderOk = !d.orderId || orders.some((o) => o.id === d.orderId);
    if (!orderOk) dropped.push("the order");
    setCustomerId(customerOk ? d.customerId : "");
    setNewCustomerName(d.newCustomerName);
    setNewCustomerContact(d.newCustomerContact);
    setBillDetails(customerOk ? d.billDetails ?? {} : {});
    setOrderId(orderOk ? d.orderId : "");
    setLines(keep(d.lines, (line) => pieceById.has(line.stockId), "piece(s) no longer in stock"));
    setLooseLines(keep(d.looseLines, (line) => looseByKey.has(looseKey(line)), "loose lot(s) no longer in stock"));
    setMiscLines(keep(d.miscLines, (line) => miscById.has(line.itemId), "misc item(s) no longer in hand"));
    setOldGold(d.oldGold);
    setBcUse(Object.fromEntries(Object.entries(d.bcUse).filter(([id]) => bcs.some((bc) => bc.id === id))));
    setReturnUse(Object.fromEntries(Object.entries(d.returnUse).filter(([id]) => returnable.some((row) => row.lineId === id))));
    setReturnWeight(d.returnWeight ?? {});
    setReturnExcess(d.returnExcess);
    setLendUse(null);
    setDiscount(d.discount);
    setGst(d.gst ?? false);
    setPaidAmt(d.paidAmt);
    setMode(d.mode);
    setPaymentDate(d.paymentDate);
    setLaterPayment(d.laterPayment);
    setBillTime(d.billTime);
    setDraftDropped(dropped);
    draft.accept();
  };
  const draftSummary = (() => {
    if (!draft.offer) return "";
    const d = draft.offer.data;
    const who = d.customerId === "new" ? d.newCustomerName : customers.find((c) => c.id === d.customerId)?.name;
    const count = (n: number, one: string, many: string) => (n ? `${n} ${n === 1 ? one : many}` : null);
    return [who || "No customer yet", count(d.lines.length, "piece", "pieces"), count(d.looseLines.length, "loose lot", "loose lots"),
      count(d.miscLines.length, "misc item", "misc items"), count(d.oldGold.length, "old metal", "old metal"), d.day !== istDate() ? `for ${dateOnly(d.day)}` : null]
      .filter(Boolean).join(" · ");
  })();
  // Started for another day: it can only be continued on that day, at that day's rates.
  const draftElsewhere = draft.offer && draft.offer.data.day !== draftDay ? draft.offer.data.day : null;

  // Another customer's money held is not theirs to spend: start again from as much as the bill takes.
  const chooseCustomer = (id: string) => {
    if (id !== customerId) {
      setReturnUse({});
      setBillDetails({});
    }
    setCustomerId(id);
    setLendUse(null);
  };

  const pieceById = new Map(pieces.map((piece) => [piece.id, piece]));
  const pieceName = (piece: Piece) => `${piece.typeName ?? "Piece"} #${piece.label ?? "-"}`;
  const available = pieces.filter((piece) => !lines.some((line) => line.stockId === piece.id));

  const addPiece = (stockId: string) => {
    const piece = pieceById.get(stockId);
    if (!piece) return;
    const fineRate = piece.metal === "Silver" ? rates.Silver : rates.Gold;
    setLines([...lines, { stockId, rate: purityRate(fineRate ?? 0, piece.melting ?? 0), makingPct: 0 }]);
  };

  const looseByKey = new Map(loose.map((row) => [looseKey(row), row]));
  const looseName = (row: Loose) => `${row.typeName ?? "Loose"} · ${lotTerms(row)}`;
  const looseAvailable = loose.filter((row) => !looseLines.some((line) => looseKey(line) === looseKey(row)));
  const addLoose = (key: string) => {
    const row = looseByKey.get(key);
    if (!row) return;
    const fineRate = row.metal === "Silver" ? rates.Silver : rates.Gold;
    setLooseLines([...looseLines, {
      itemTypeId: row.itemTypeId, melting: row.melting, wastage: row.wastage, making: row.making,
      weight: 0, pieces: row.counted ? 1 : null, rate: purityRate(fineRate ?? 0, row.melting), makingPct: 0,
    }]);
  };
  const updateLoose = (index: number, field: "weight" | "pieces" | "rate" | "makingPct", value: number) => {
    setLooseLines(looseLines.map((line, i) => (i === index ? { ...line, [field]: value } : line)));
  };

  const miscById = new Map(misc.map((row) => [row.id, row]));
  const miscAvailable = misc.filter((row) => !miscLines.some((line) => line.itemId === row.id));
  const updateMisc = (index: number, field: "qty" | "unitPrice", value: number) => {
    setMiscLines(miscLines.map((line, i) => (i === index ? { ...line, [field]: value } : line)));
  };
  const pricedMisc = miscLines.map((line) => ({ ...line, amt: round2(line.qty * line.unitPrice) }));

  // Delivering an order: bring in its customer and its piece, priced at the booked rate if there is one.
  const order = orders.find((o) => o.id === orderId);
  const chooseOrder = (id: string) => {
    setOrderId(id);
    const chosen = orders.find((o) => o.id === id);
    if (!chosen) return;
    if (chosen.customerId) chooseCustomer(chosen.customerId);
    const added = chosen.stockIds
      .filter((stockId) => pieceById.has(stockId) && !lines.some((line) => line.stockId === stockId))
      .map((stockId) => {
        const piece = pieceById.get(stockId)!;
        const fineRate = chosen.bookedRate ?? (piece.metal === "Silver" ? rates.Silver : rates.Gold) ?? 0;
        return { stockId, rate: purityRate(fineRate, piece.melting ?? 0), makingPct: 0 };
      });
    setLines([...lines, ...added]);
  };

  const updateOldGold = (index: number, field: keyof OldGold, value: string | number) => {
    setOldGold(oldGold.map((old, i) => (i === index ? { ...old, [field]: value } : old)));
  };
  const suggestOldValue = (old: OldGold) => {
    const fineRate = (old.metal === "Silver" ? rates.Silver : rates.Gold) ?? 0;
    return round2((old.weight * old.melting * fineRate) / 100);
  };

  const updateLine = (index: number, field: "rate" | "makingPct" | "weight", value: number | null) => {
    setLines(lines.map((line, i) => (i === index ? { ...line, [field]: value } : line)));
  };

  // A piece is priced on its weight at the sale: the tag's unless another was entered.
  const billedWeight = (line: Line) => line.weight ?? pieceById.get(line.stockId)?.netWeight ?? 0;
  const priced = lines.map((line) => ({
    ...line,
    ...priceSaleLine({ netWeight: billedWeight(line), rate: line.rate, makingPct: line.makingPct }, gstPct),
  }));
  const pricedLoose = looseLines.map((line) => ({
    ...line,
    ...priceSaleLine({ netWeight: line.weight, rate: line.rate, makingPct: line.makingPct }, gstPct),
  }));
  const computedAmt = round2([...priced, ...pricedLoose, ...pricedMisc].reduce((sum, line) => sum + line.amt, 0));
  const gstAmt = round2([...priced, ...pricedLoose].reduce((sum, line) => sum + line.gst, 0));
  const totalAmt = round2(computedAmt - discount);
  const advance = order?.advance ?? 0;
  const oldGoldAmt = round2(oldGold.reduce((sum, old) => sum + old.amt, 0));
  // Only the chosen customer's BCs count, should the customer be changed after one was used.
  const customerBcs = bcs.filter((row) => row.customerId === customerId);
  const readyBcs = customerBcs.filter((row) => row.matured);
  const bcUsed = readyBcs.map((row) => ({ bcId: row.id, amt: bcUse[row.id] ?? 0 })).filter((use) => use.amt > 0);
  const bcAmt = round2(bcUsed.reduce((sum, use) => sum + use.amt, 0));
  const heldAmt = held.find((row) => row.customerId === customerId)?.amt ?? 0;
  const owedBefore = udhari.find((row) => row.customerId === customerId)?.amt ?? 0;
  // Pieces brought back: the credit clears what is still owed on their own bills, then this bill;
  // what is over pays what else the customer owes, and the rest is kept for them or paid back.
  const customerReturnable = isNewCustomer ? [] : returnable.filter((row) => row.customerId === customerId);
  const returnsChosen = customerReturnable.filter((row) => returnUse[row.lineId] !== undefined).map((row) => ({ ...row, credit: returnUse[row.lineId] }));
  const returnCredit = round2(returnsChosen.reduce((sum, row) => sum + row.credit, 0));
  const toOwnBills = round2([...new Set(returnsChosen.map((row) => row.billId))].reduce((sum, billId) => {
    const ofBill = returnsChosen.filter((row) => row.billId === billId);
    return sum + Math.min(round2(ofBill.reduce((total, row) => total + row.credit, 0)), ofBill[0].billDue);
  }, 0));
  // Payments received on a corrected bill later stay on it, so they come off first.
  const billNeeds = Math.max(0, round2(totalAmt - advance - oldGoldAmt - bcAmt - laterPaid));
  const returnOnBill = Math.min(round2(returnCredit - toOwnBills), billNeeds);
  const returnExcessAmt = round2(returnCredit - toOwnBills - returnOnBill);
  const excessToDues = Math.min(returnExcessAmt, Math.max(0, round2(owedBefore - toOwnBills)));
  const excessLeft = round2(returnExcessAmt - excessToDues);
  const forLend = Math.max(0, round2(billNeeds - returnOnBill));
  const fromLend = heldAmt > 0 ? lendUse ?? Math.min(heldAmt, forLend) : 0;
  const balanceDue = round2(forLend - fromLend - paidAmt);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!customerId) return setError("Choose a customer.");
    if (lines.length === 0 && looseLines.length === 0 && miscLines.length === 0) return setError("Add at least one piece, loose item or misc item to the bill.");
    if (edit && !reason.trim()) return setError("Write what was wrong with the bill.");

    setLoading(true);
    const payload = {
      date: dayShown,
      time: billTime || undefined,
      customerId: isNewCustomer ? undefined : customerId,
      newCustomer: isNewCustomer ? { name: newCustomerName, contact: newCustomerContact } : undefined,
      // Without GST only the address is asked for, so only it is sent.
      billDetails: gst ? billDetails : { address: billDetails.address },
      orderId: orderId || undefined,
      items: lines,
      loose: looseLines,
      misc: miscLines,
      oldGold,
      bcs: bcUsed,
      fromLend,
      returns: returnsChosen.map((row) => ({ lineId: row.lineId, amt: row.credit, weight: row.stockId ? returnWeight[row.lineId] ?? row.weight : undefined })),
      returnExcess,
      discount,
      gst,
      paidAmt,
      mode,
      paymentDate: paymentDate || undefined,
    };
    const res = edit ? await editSale(edit.id, payload, reason) : await createSale(payload);

    if (res.success) {
      draft.clear();
      if (onSaved) onSaved();
      else {
        router.push(`/sales/${res.id}`);
        router.refresh();
      }
    } else {
      setLoading(false);
      setError(res.error ?? (edit ? "Could not save the corrected bill." : "Failed to create the sale."));
    }
  };

  // What is left for a BC to cover, before what this BC itself covers; then what is left for money.
  // A payment beyond this bill goes to what the customer already owes, as far as it goes.
  const forBc = (id: string) => Math.max(0, round2(totalAmt - advance - oldGoldAmt - bcAmt - laterPaid + (bcUse[id] ?? 0)));
  const toPay = Math.max(0, round2(forLend - fromLend));
  const towardsOld = Math.max(0, round2(paidAmt - toPay));

  // The bill on the left; what it comes to stays in view on the right while the pieces are added.
  return (
    <form onSubmit={handleSubmit} className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_21rem]">
      <div className="space-y-6">
        {draft.offer && (
          <DraftBanner
            savedAt={draft.offer.savedAt}
            summary={draftSummary}
            onContinue={draftElsewhere ? undefined : continueDraft}
            onDiscard={draft.discard}
            note={draftElsewhere && (
              <>It was started for {dateOnly(draftElsewhere)} and is priced at that day&apos;s rates.{" "}
                <a href={draftElsewhere === istDate() ? "/sales/new" : `/sales/new?date=${draftElsewhere}`} className={linkClass}>Open {dateOnly(draftElsewhere)}</a> to continue it.</>
            )}
          />
        )}
        {draftDropped.length > 0 && (
          <Notice tone="warn">The unfinished bill was filled back. Left out, as no longer there: {draftDropped.join(", ")}.</Notice>
        )}
        {edit && (
          <Notice tone="warn" title="Editing a saved bill">
            Saving puts the bill right everywhere as if it had been entered this way: stock, cash book and the day book of its day.
            {laterPaid > 0 && <> The {inr(laterPaid)} received on it later stays as it was.</>}
          </Notice>
        )}
        {!edit && date && (
          <Notice tone="info">
            This bill, and any payment or old metal on it, will be dated <strong className="font-semibold">{dateOnly(date)}</strong>.
          </Notice>
        )}

        <Card title="Customer">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className={orders.length === 0 && !isNewCustomer ? "sm:col-span-2" : ""}>
              <SearchPicker
                label="Customer"
                items={customers}
                itemKey={(customer) => customer.id}
                itemText={(customer) => `${customer.name ?? ""}${customer.type === "staff" ? " staff" : ""}`}
                renderItem={(customer) => (
                  <span className={`min-w-0 flex-1 truncate ${customer.id === customerId ? "font-medium text-fg" : "text-fg"}`}>
                    {customer.name}
                    {customer.type === "staff" && <span className="text-fg-3"> (staff)</span>}
                  </span>
                )}
                onPick={(customer) => chooseCustomer(customer.id)}
                selected={isNewCustomer ? "New customer" : (customers.find((c) => c.id === customerId)?.name ?? "")}
                extra={{
                  label: "+ Add new customer",
                  onPick: (typed) => {
                    chooseCustomer("new");
                    if (typed) setNewCustomerName(typed);
                  },
                }}
                placeholder="Search a customer by name"
                emptyText="No customer matches."
              />
            </div>

            {orders.length > 0 && (
              <SelectField
                label="Delivering an order?"
                value={orderId}
                onChange={(e) => chooseOrder(e.target.value)}
                hint={order?.bookedRate ? `Rate was booked at ${inr(order.bookedRate)} per gram fine; the order's piece is billed at that rate.` : undefined}
              >
                <option value="">No, a normal sale</option>
                {orders.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name} · {customers.find((c) => c.id === o.customerId)?.name ?? "customer"} · advance {inr(o.advance)}
                  </option>
                ))}
              </SelectField>
            )}

            {isNewCustomer && (
              <>
                <Field
                  label="New customer name"
                  type="text"
                  value={newCustomerName}
                  onChange={(e) => setNewCustomerName(e.target.value)}
                  autoFocus
                  required
                />
                <Field
                  label="Contact number (optional)"
                  type="tel"
                  value={newCustomerContact}
                  onChange={(e) => setNewCustomerContact(e.target.value)}
                />
              </>
            )}

            {customerId && (
              <>
                <Field label="Address (optional)" type="text" {...detail("address")} hint="Printed on the bill and kept for this customer." />
                {gst && (
                  <>
                    <Field label="Purchaser GST No. (optional)" type="text" maxLength={15} {...detail("gstin")} placeholder="e.g. 27ABCDE1234F1Z5" />
                    <Field label="PAN No. (optional)" type="text" maxLength={10} {...detail("pan")} placeholder="e.g. ABCDE1234F" />
                  </>
                )}
              </>
            )}
          </div>
        </Card>

        <Card title="Pieces">
          <PieceSearch
            pieces={available}
            onPick={(piece) => addPiece(piece.id)}
            placeholder={available.length === 0 ? "No more pieces available" : "Add a piece: label, type, weight or HUID"}
            emptyText="No piece in stock matches."
          />

          {priced.length === 0 ? (
            <p className="mt-4 rounded-xl border border-dashed border-line-strong px-4 py-8 text-center text-sm text-fg-3">No pieces on this bill yet.</p>
          ) : (
            <div className="mt-2 divide-y divide-line">
              {priced.map((line, index) => {
                const piece = pieceById.get(line.stockId)!;
                return (
                  <div key={line.stockId} className="space-y-3 py-5 last:pb-0">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-fg">{pieceName(piece)}</p>
                        <p className="text-[13px] text-fg-3">{piece.metal} · {grams(piece.netWeight)} · {piece.melting ?? 0}% melting</p>
                      </div>
                      <div className="flex items-center gap-2">
                        <p className="font-serif text-lg font-medium text-fg tabular-nums">{inr(line.amt)}</p>
                        <button
                          type="button"
                          onClick={() => setLines(lines.filter((_, i) => i !== index))}
                          aria-label={`Remove ${pieceName(piece)}`}
                          title="Remove"
                          className={`-my-1 ${iconButtonClass} hover:text-bad`}
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                      <NumField
                        label="Weight on scale (g)"
                        type="number"
                        step="0.001"
                        min="0.001"
                        value={line.weight === 0 ? "" : billedWeight(line) || ""}
                        // The tag's weight is kept as "no change", so a bill only records a real difference.
                        onChange={(e) => {
                          const typed = e.target.value === "" ? 0 : Number(e.target.value);
                          updateLine(index, "weight", Math.abs(typed - (piece.netWeight ?? 0)) < 0.0005 ? null : typed);
                        }}
                        required
                      />
                      <NumField
                        label="Rate (₹/g at this purity)"
                        type="number"
                        step="0.01"
                        min="0.01"
                        value={line.rate || ""}
                        onChange={(e) => updateLine(index, "rate", Number(e.target.value))}
                        required
                      />
                      <NumField
                        label="Making % (with wastage)"
                        type="number"
                        step="0.001"
                        min="0"
                        value={line.makingPct || ""}
                        onChange={(e) => updateLine(index, "makingPct", Number(e.target.value))}
                        placeholder="e.g. 12"
                      />
                      <FinalPriceField
                        netWeight={billedWeight(line)}
                        rate={line.rate}
                        amt={line.amt}
                        gstPct={gstPct}
                        onMakingPct={(pct) => updateLine(index, "makingPct", pct)}
                      />
                    </div>
                    <p className="text-[13px] text-fg-3 tabular-nums">
                      Metal {inr(line.metalValue)} · Making {inr(line.makingAmt)}{gst && <> · GST {GST_PCT}% {inr(line.gst)}</>}
                    </p>
                    {line.weight != null && line.weight > 0 && (
                      <p className="text-[13px] text-warn tabular-nums">
                        Tag {grams(piece.netWeight)} → billing {grams(line.weight)} ({line.weight > (piece.netWeight ?? 0) ? "+" : "−"}{grams(Math.abs(round3(line.weight - (piece.netWeight ?? 0))))}).
                        {" "}The piece is sold all the same; the difference is not recorded elsewhere.
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </Card>

        {loose.length > 0 && (
          <Card title="Loose metal" hint="Mani, phuli, nath and other loose stock, sold by weight out of one lot. Phuli and nath are counted in pieces too.">
            <SearchPicker
              items={looseAvailable}
              itemKey={looseKey}
              itemText={(row) => `${looseName(row)} ${row.metal ?? ""}`}
              renderItem={(row) => (
                <>
                  <span className="min-w-0 flex-1 truncate text-fg">
                    <span className="font-medium">{row.typeName ?? "Loose"}</span>
                    <span className="text-fg-3"> · {lotTerms(row)} · {row.metal ?? "-"}</span>
                  </span>
                  <span className="text-fg-2 tabular-nums">{inStock(row)}</span>
                </>
              )}
              onPick={(row) => addLoose(looseKey(row))}
              placeholder={looseAvailable.length === 0 ? "No more loose metal available" : "Add loose metal: type, melting or metal"}
              emptyText="No loose metal in stock matches."
            />

            {pricedLoose.length > 0 && (
              <div className="mt-2 divide-y divide-line">
                {pricedLoose.map((line, index) => {
                  const row = looseByKey.get(looseKey(line))!;
                  return (
                    <div key={looseKey(line)} className="space-y-3 py-5 last:pb-0">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-fg">{looseName(row)}</p>
                          <p className="text-[13px] text-fg-3">
                            {row.metal} · {inStock(row)}
                            {row.piecesPerGram && line.weight > 0 ? ` · about ${Math.round(line.weight * row.piecesPerGram)} pieces on this bill` : ""}
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <p className="font-serif text-lg font-medium text-fg tabular-nums">{inr(line.amt)}</p>
                          <button
                            type="button"
                            onClick={() => setLooseLines(looseLines.filter((_, i) => i !== index))}
                            aria-label={`Remove ${looseName(row)}`}
                            title="Remove"
                            className={`-my-1 ${iconButtonClass} hover:text-bad`}
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </div>
                      </div>
                      <div className={`grid grid-cols-2 gap-4 ${row.counted ? "sm:grid-cols-3" : "sm:grid-cols-4"}`}>
                        {row.counted && (
                          <NumField
                            label="Pieces"
                            type="number"
                            step="1"
                            min="1"
                            max={row.pieces}
                            value={line.pieces || ""}
                            onChange={(e) => updateLoose(index, "pieces", Number(e.target.value))}
                            hint={line.pieces === row.pieces ? "The last of this lot: a small leftover weight is written off." : undefined}
                            required
                          />
                        )}
                        <NumField
                          label="Weight (g)"
                          type="number"
                          step="0.001"
                          min="0.001"
                          max={row.counted && line.pieces === row.pieces ? round3(row.weight + 0.05) : row.weight}
                          value={line.weight || ""}
                          onChange={(e) => updateLoose(index, "weight", Number(e.target.value))}
                          required
                        />
                        <NumField
                          label="Rate (₹/g at this purity)"
                          type="number"
                          step="0.01"
                          min="0.01"
                          value={line.rate || ""}
                          onChange={(e) => updateLoose(index, "rate", Number(e.target.value))}
                          required
                        />
                        <NumField
                          label="Making % (with wastage)"
                          type="number"
                          step="0.001"
                          min="0"
                          value={line.makingPct || ""}
                          onChange={(e) => updateLoose(index, "makingPct", Number(e.target.value))}
                          placeholder="e.g. 12"
                        />
                        <FinalPriceField
                          netWeight={line.weight}
                          rate={line.rate}
                          amt={line.amt}
                          gstPct={gstPct}
                          onMakingPct={(pct) => updateLoose(index, "makingPct", pct)}
                        />
                      </div>
                      <p className="text-[13px] text-fg-3 tabular-nums">
                        Metal {inr(line.metalValue)} · Making {inr(line.makingAmt)}{gst && <> · GST {GST_PCT}% {inr(line.gst)}</>}
                      </p>
                    </div>
                  );
                })}
              </div>
            )}
          </Card>
        )}

        {(misc.length > 0 || miscLines.length > 0) && (
          <Card title="Misc items" hint="Stones and other misc items sold with the metal, such as the moonga in a panchdhatu ring. Quantity × unit price, no GST.">
            <SearchPicker
              items={miscAvailable}
              itemKey={(row) => row.id}
              itemText={(row) => row.name}
              renderItem={(row) => (
                <>
                  <span className="min-w-0 flex-1 truncate font-medium text-fg">{row.name}</span>
                  <span className="text-fg-2 tabular-nums">{row.inHand} {row.unit ?? ""} in stock</span>
                </>
              )}
              onPick={(row) => setMiscLines([...miscLines, { itemId: row.id, qty: 0, unitPrice: 0 }])}
              placeholder={miscAvailable.length === 0 ? "No more misc items in stock" : "Add a misc item: stone or other"}
              emptyText="No misc item in stock matches."
            />

            {pricedMisc.length > 0 && (
              <div className="mt-2 divide-y divide-line">
                {pricedMisc.map((line, index) => {
                  const row = miscById.get(line.itemId);
                  const name = row?.name ?? "Misc item";
                  return (
                    <div key={line.itemId} className="space-y-3 py-5 last:pb-0">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-fg">{name}</p>
                          <p className="text-[13px] text-fg-3">{row ? `${row.inHand} ${row.unit ?? ""} in stock` : ""}</p>
                        </div>
                        <div className="flex items-center gap-2">
                          <p className="font-serif text-lg font-medium text-fg tabular-nums">{inr(line.amt)}</p>
                          <button
                            type="button"
                            onClick={() => setMiscLines(miscLines.filter((_, i) => i !== index))}
                            aria-label={`Remove ${name}`}
                            title="Remove"
                            className={`-my-1 ${iconButtonClass} hover:text-bad`}
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </div>
                      </div>
                      <div className="grid grid-cols-2 gap-4">
                        <NumField
                          label={`Quantity${row?.unit ? ` (${row.unit})` : ""}`}
                          type="number"
                          step="0.001"
                          min="0.001"
                          max={row?.inHand}
                          value={line.qty || ""}
                          onChange={(e) => updateMisc(index, "qty", Number(e.target.value))}
                          required
                        />
                        <NumField
                          label={`Unit price (₹${row?.unit ? ` per ${row.unit}` : ""})`}
                          type="number"
                          step="0.01"
                          min="0.01"
                          value={line.unitPrice || ""}
                          onChange={(e) => updateMisc(index, "unitPrice", Number(e.target.value))}
                          required
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </Card>
        )}

        {customerReturnable.length > 0 && (
          <Card
            title="Returned from an earlier bill"
            hint={`What this customer bought in the last ${returnDays} days. A piece taken back goes into stock under a new label, shown on the bill once saved, and the credit is set against this bill. The earlier bill stays as it is.`}
            flush
          >
            <ul>
              {customerReturnable.map((row) => {
                const chosen = returnUse[row.lineId] !== undefined;
                const credit = returnUse[row.lineId] ?? 0;
                const weighs = returnWeight[row.lineId] ?? row.weight;
                const tag = row.tagWeight ?? row.weight;
                const off = round3(weighs - tag);
                const gst = row.amt > 0 ? round2((row.gst * credit) / row.amt) : 0;
                return (
                  <li key={row.lineId} className="space-y-3 border-t border-line px-5 py-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-fg">{row.name}</p>
                        <p className="text-[13px] text-fg-3">
                          Bill of {dateOnly(row.billDay)} · {row.metal ?? "-"} · {grams(row.weight)} · {row.melting}% · paid {inr(row.paid)}
                          {row.tagWeight != null && Math.abs(row.weight - row.tagWeight) > 0.0005 && <> · tag {grams(row.tagWeight)}</>}
                          {row.billDue > 0 && <> · <span className="text-warn">{inr(row.billDue)} still owed on that bill</span></>}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          const next = { ...returnUse };
                          if (chosen) delete next[row.lineId];
                          else next[row.lineId] = row.paid;
                          setReturnUse(next);
                          if (chosen) setReturnWeight(Object.fromEntries(Object.entries(returnWeight).filter(([id]) => id !== row.lineId)));
                          setLendUse(null);
                        }}
                        className={btn(chosen ? "ghost" : "secondary", "sm")}
                      >
                        {chosen ? "Remove" : "Take back"}
                      </button>
                    </div>
                    {chosen && (
                      <div className={row.stockId ? "grid grid-cols-1 items-start gap-4 sm:grid-cols-2" : undefined}>
                      {row.stockId && (
                        <NumField
                          label="Weight now (g)"
                          type="number"
                          step="0.001"
                          min="0.001"
                          value={weighs || ""}
                          onChange={(e) => setReturnWeight({ ...returnWeight, [row.lineId]: Number(e.target.value) })}
                          hint={weighs > 0 && Math.abs(off) > 0.0005
                            ? <span className="text-warn">Tag {grams(tag)} → {grams(weighs)} ({off > 0 ? "+" : "−"}{grams(Math.abs(off))}). It goes into stock at this weight: write a new tag.</span>
                            : "Weigh it with its kadi or lock on. The credit does not change with the weight."}
                          required
                        />
                      )}
                      <NumField
                        label="Credit given (₹)"
                        type="number"
                        step="0.01"
                        min="0.01"
                        max={row.paid}
                        value={credit || ""}
                        onChange={(e) => setReturnUse({ ...returnUse, [row.lineId]: Number(e.target.value) })}
                        hint={`At most ${inr(row.paid)}, what was paid for it. GST reversed on the credit note: ${inr(gst)}.`}
                        required
                      />
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </Card>
        )}

        <Card
          title="Old metal in exchange"
          hint={oldGold.length === 0 ? "Add old metal the customer is giving against this bill." : undefined}
          action={
            <button type="button" onClick={() => setOldGold([...oldGold, { metal: "Gold", weight: 0, melting: 0, amt: 0 }])} className={btn("secondary", "sm")}>
              <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add old item
            </button>
          }
          flush={oldGold.length === 0}
        >
          {oldGold.length === 0 ? <div className="pb-1" /> : (
            <div className="divide-y divide-line">
              {oldGold.map((old, index) => (
                <div key={index} className="grid grid-cols-2 items-end gap-4 py-5 first:pt-0 last:pb-0 md:grid-cols-[repeat(4,minmax(0,1fr))_auto]">
                  <SelectField label="Metal" value={old.metal} onChange={(e) => updateOldGold(index, "metal", e.target.value)}>
                    <option value="Gold">Gold</option>
                    <option value="Silver">Silver</option>
                    <option value="Phuli">Phuli</option>
                  </SelectField>
                  <NumField label="Weight (g)" type="number" step="0.001" min="0.001" value={old.weight || ""} onChange={(e) => updateOldGold(index, "weight", Number(e.target.value))} required />
                  <NumField label="Melting (%)" type="number" step="0.001" min="0.001" max="100" value={old.melting || ""} onChange={(e) => updateOldGold(index, "melting", Number(e.target.value))} required />
                  <NumField label="Agreed value (₹)" type="number" step="0.01" min="0.01" value={old.amt || ""} onChange={(e) => updateOldGold(index, "amt", Number(e.target.value))} placeholder={String(suggestOldValue(old) || "")} required />
                  <div className="col-span-2 flex h-10 items-center justify-between gap-3 md:col-span-1">
                    <button type="button" onClick={() => updateOldGold(index, "amt", suggestOldValue(old))} className={`text-[13px] ${linkClass}`}>
                      Use {inr(suggestOldValue(old))}
                    </button>
                    <button type="button" onClick={() => setOldGold(oldGold.filter((_, i) => i !== index))} aria-label="Remove old item" title="Remove" className={`${iconButtonClass} hover:text-bad`}>
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>

      <aside className="lg:sticky lg:top-24">
        <Card title="Payment">
          <div className="space-y-4">
            <div className="space-y-1.5">
              <span className={labelClass}>GST</span>
              <label className="flex h-11 items-center gap-2 text-sm text-fg">
                <input type="checkbox" checked={gst} onChange={(e) => setGst(e.target.checked)} className="h-4 w-4 accent-current" />
                Charge GST ({GST_PCT}%)
              </label>
              <p className="text-[13px] text-fg-3">
                {gst ? `${inr(gstAmt)} on the metal and making. Misc items carry none.` : "On the metal and making of each piece and loose line."}
              </p>
            </div>
            <NumField
              label="Discount (₹)"
              type="number"
              step="0.01"
              min="0"
              max={computedAmt}
              value={discount || ""}
              onChange={(e) => setDiscount(Number(e.target.value))}
            />
            {customerBcs.map((row) => {
              const name = `BC${row.cardNo ? ` card ${row.cardNo}` : ""}`;
              if (!row.matured) {
                return (
                  <Notice key={row.id} tone="info">
                    {name}: {row.monthsPaid} of {row.months} instalments paid. It can be used from {dateOnly(row.maturesOn)}.{" "}
                    <a href={`/bc/${row.id}`} target="_blank" rel="noreferrer" className={linkClass}>Open</a>
                  </Notice>
                );
              }
              const most = Math.min(row.balance, forBc(row.id));
              return (
                <NumField
                  key={row.id}
                  label={`From ${name} (₹)`}
                  type="number"
                  step="0.01"
                  min="0"
                  max={most}
                  value={bcUse[row.id] || ""}
                  onChange={(e) => setBcUse({ ...bcUse, [row.id]: Number(e.target.value) })}
                  hint={
                    <>
                      {inr(row.balance)} left on it.{" "}
                      {most > 0 && (bcUse[row.id] ?? 0) !== most && (
                        <button type="button" onClick={() => setBcUse({ ...bcUse, [row.id]: most })} className={linkClass}>Use {inr(most)}</button>
                      )}
                    </>
                  }
                />
              );
            })}
            {heldAmt > 0 && (
              <NumField
                label="From money the shop holds (₹)"
                type="number"
                step="0.01"
                min="0"
                max={Math.min(heldAmt, forLend)}
                value={fromLend || ""}
                onChange={(e) => setLendUse(Number(e.target.value))}
                hint={`${inr(heldAmt)} held for this customer (सावकारी). Set 0 to keep it held.`}
              />
            )}
            {returnExcessAmt > 0 && (
              <>
                <Notice tone="info">
                  The returned pieces come to {inr(returnExcessAmt)} more than this bill.
                  {excessToDues > 0 && <> {inr(excessToDues)} of it pays what the customer already owes, oldest first.</>}
                  {excessLeft > 0 && <> {inr(excessLeft)} is left for the customer.</>}
                </Notice>
                {excessLeft > 0 && (
                  <SelectField label={`The ${inr(excessLeft)} left over`} value={returnExcess} onChange={(e) => setReturnExcess(e.target.value as ExcessTo)}>
                    <option value="lend">Keep for the customer (सावकारी)</option>
                    <option value="cash">Pay back in cash (Vault)</option>
                    <option value="online">Pay back online (Bank)</option>
                  </SelectField>
                )}
              </>
            )}
            <NumField
              label={edit ? "Amount paid with the bill (₹)" : "Amount paid now (₹)"}
              type="number"
              step="0.01"
              min="0"
              max={round2(toPay + owedBefore)}
              value={paidAmt || ""}
              onChange={(e) => setPaidAmt(Number(e.target.value))}
              hint={owedBefore > 0 ? `The customer already owes ${inr(owedBefore)} (earlier bills, loan, repairs). Anything paid beyond this bill goes to that, oldest first.` : undefined}
            />
            <SelectField label="Payment mode" value={mode} onChange={(e) => setMode(e.target.value)}>
              <option value="cash">Cash (Vault)</option>
              <option value="online">Online (Bank)</option>
            </SelectField>
            {edit && (
              <Field
                label="Bill date"
                type="date"
                max={istDate()}
                value={billDay}
                onChange={(e) => setBillDay(e.target.value)}
                required
              />
            )}
            <Field
              label="Time of sale"
              type="time"
              value={billTime}
              onChange={(e) => setBillTime(e.target.value)}
              hint={edit ? undefined : "Leave empty for the time now."}
              required={Boolean(edit)}
            />
            {dayShown && !laterPayment && (
              <button type="button" onClick={() => setLaterPayment(true)} className={`text-[13px] ${linkClass}`}>
                Money received on a later day than the bill?
              </button>
            )}
            {dayShown && laterPayment && (
              <Field
                label="Money received on (not the bill date)"
                type="date"
                min={dayShown}
                value={paymentDate}
                onChange={(e) => setPaymentDate(e.target.value)}
                hint="Leave empty to use the bill date. When this bill replaces a cancelled one, choose the day of the correction, so earlier days stay as they were counted."
              />
            )}
            {dayShown && paymentDate && paymentDate !== dayShown && paidAmt > 0 && (
              <Notice tone="warn">
                The bill is dated {dateOnly(dayShown)} but the money goes in on {dateOnly(paymentDate)}, so on {dateOnly(dayShown)} this bill shows as उधारी.
                {edit
                  ? <> If the sale was really on {dateOnly(paymentDate)}, change the bill date instead.</>
                  : <> If the sale was really on {dateOnly(paymentDate)}, close this and enter it from that day&apos;s day book instead.</>}
              </Notice>
            )}

            <dl className="space-y-2 pt-1">
              <SummaryRow label="Computed amount" value={inr(computedAmt)} />
              {gst && <SummaryRow label={`Of it, GST ${GST_PCT}%`} value={inr(gstAmt)} />}
              <SummaryRow label="Discount" value={`− ${inr(discount)}`} />
              <SummaryRow label="Bill total" value={inr(totalAmt)} strong />
              {advance > 0 && <SummaryRow label="Order advance" value={inr(advance)} tone="ok" />}
              {oldGoldAmt > 0 && <SummaryRow label="Old metal" value={inr(oldGoldAmt)} tone="ok" />}
              {bcAmt > 0 && <SummaryRow label="From BC" value={inr(bcAmt)} tone="ok" />}
              {toOwnBills > 0 && <SummaryRow label="Returned: to its own bill's balance" value={inr(toOwnBills)} />}
              {returnOnBill > 0 && <SummaryRow label="Returned pieces" value={inr(returnOnBill)} tone="ok" />}
              {fromLend > 0 && <SummaryRow label="From money held" value={inr(fromLend)} tone="ok" />}
              {laterPaid > 0 && <SummaryRow label="Paid later (stays)" value={inr(laterPaid)} tone="ok" />}
              <SummaryRow label={edit ? "Paid with the bill" : "Paid now"} value={inr(paidAmt)} tone="ok" />
              {towardsOld > 0 && <SummaryRow label="Of it, towards what is owed" value={inr(towardsOld)} />}
              <SummaryRow label="Balance due" value={inr(Math.max(0, balanceDue))} tone={balanceDue > 0 ? "accent" : undefined} />
              {excessToDues > 0 && <SummaryRow label="Returned: to what is owed" value={inr(excessToDues)} />}
              {excessLeft > 0 && <SummaryRow label={returnExcess === "lend" ? "Returned: kept as सावकारी" : "Returned: paid back"} value={inr(excessLeft)} />}
            </dl>

            {edit && (
              <Field
                label="What was wrong"
                type="text"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="e.g. Entered on the wrong day"
                hint="Kept with the bill as it was before, in the audit log."
                required
              />
            )}

            {error && <p role="alert" className="text-sm text-bad">{error}</p>}

            <div className="flex flex-col gap-2 pt-1">
              <button type="submit" disabled={loading} className={btn()}>
                {loading ? "Saving..." : edit ? "Save corrected bill" : "Save sale"}
              </button>
              <button type="button" onClick={() => (onCancel ? onCancel() : router.back())} className={btn("ghost")}>
                Cancel
              </button>
            </div>
          </div>
        </Card>
      </aside>
    </form>
  );
}
