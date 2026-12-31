"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { createPurchase, createSupplier, editPurchase, PurchasePayload } from "@/app/actions/purchases";
import { Plus, Trash2, CheckCircle2, Lock } from "lucide-react";
import { NumField, Segmented } from "@/components/controls";
import { SearchPicker } from "@/components/SearchPicker";
import { CreditFields } from "@/components/CreditFields";
import type { Credit } from "@/components/CreditFields";
import { Card, Field, Notice, SelectField, SummaryRow } from "@/components/ui";
import { DraftBanner, useBillDraft } from "@/components/BillDraft";
import { btn, iconButtonClass, inputClass, labelClass } from "@/lib/styles";
import { dateOnly, grams, inr, istDate } from "@/lib/format";
import type { OpenReturn } from "@/lib/supplier-return";
import { AMOUNT_LEEWAY_PCT, amountLeeway, billFigures, FINE_LEEWAY, finePrice, MILLIGRAM, PAISA } from "@/lib/purchase-calc";
import { GST_PCT, round2, round3 } from "@/lib/pricing";
import { STANDARDS, Standard } from "@/lib/standards";

type Supplier = { id: string; name: string | null };
type ItemType = { id: string; name: string; metal: string | null };
type OpenOrder = { id: string; name: string | null; metal: string | null; customerName: string | null };
// What was changed on the form about one returned piece; anything not set keeps its default.
type ReturnPick = { take?: boolean; labourBack?: boolean };

// An item as the form holds it. `inShop` is set for an item of a saved bill that is already
// labelled or in loose stock: its type and weights are locked and it cannot be removed.
type FormItem = PurchasePayload["items"][number] & { inShop?: boolean };

// A saved bill opened for correction (owner only).
export type PurchaseEdit = {
  id: string;
  usedReturns: string[]; // returned pieces this bill already takes off
  initial: {
    supplierId: string;
    metal: "Gold" | "Silver";
    standard: Standard;
    rate: number | null;
    adjustment: number;
    fineAdjustment: number;
    billLabour: number;
    gst: boolean;
    date: string; // YYYY-MM-DD
    time: string; // HH:MM
    paidAmt: number; // paid along with the bill
    mode: "cash" | "online";
    items: FormItem[];
  };
  // Why the supplier cannot change, if it cannot: items in stock, or money set against their accounts.
  supplierLocked: string | null;
  metalLocked: boolean;
  // Saved with the older fine formula (÷ standard): saving it again counts its fine in pure grams.
  oldFormula: boolean;
  // Paid later than the bill, in rupees and in fine (pure grams); these stay as they are.
  paidLater: { cash: number; fine: number };
};

const blankItem = (): FormItem => ({ itemTypeId: "", grossWeight: 0, netWeight: 0, melting: 0, wastage: 0, making: 0, extraCharges: 0 });

export function PurchaseForm({
  suppliers,
  itemTypes,
  orders,
  returns,
  date,
  metal,
  onSaved,
  onCancel,
  edit,
}: {
  suppliers: Supplier[];
  itemTypes: ItemType[];
  orders: OpenOrder[];
  returns: OpenReturn[];
  // Given when the place the form is opened from settles the metal (a purchase head of the day
  // book): the bill is of that metal and the choice is not offered.
  metal?: "Gold" | "Silver";
  // The bill's day to start from, when the form is opened for a day other than today.
  date?: string;
  // Given when the form is shown inside another screen (the day book's popup), which then
  // decides what happens next. Left out, a saved bill leads to the list and Cancel goes back a page.
  onSaved?: () => void;
  onCancel?: () => void;
  edit?: PurchaseEdit;
}) {
  const router = useRouter();
  const start = edit?.initial;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<string[] | null>(null);

  const [formData, setFormData] = useState({
    supplierId: start?.supplierId ?? "",
    metal: start?.metal ?? metal ?? "Gold",
    rate: start?.rate ?? 0,
    paidAmt: start?.paidAmt ?? 0,
    mode: start?.mode ?? "cash",
  });
  // The rate is not known yet: the bill owes its fine in grams until it is fixed.
  const [ratePending, setRatePending] = useState(start ? start.rate === null : false);
  const [credit, setCredit] = useState<Credit>({ creditDays: "", dueDate: "" });
  const [reason, setReason] = useState("");
  const [standard, setStandard] = useState<Standard>(start?.standard ?? "995");
  // Returned pieces: a new bill takes off all of its supplier's unless unticked; a saved one, those
  // it already took.
  const [picks, setPicks] = useState<Record<string, ReturnPick>>({});
  const takes = (ret: OpenReturn, chosen: Record<string, ReturnPick>) => chosen[ret.id]?.take ?? (edit ? edit.usedReturns.includes(ret.id) : true);
  const givesLabour = (ret: OpenReturn, chosen: Record<string, ReturnPick>) => chosen[ret.id]?.labourBack ?? ret.labourBack;
  const labourOwed = (ret: OpenReturn) => Math.max(0, round2(ret.billedLabour - ret.labourUsed));
  const returnsOf = (supplierId: string, billMetal: string) => returns.filter((ret) =>
    ret.supplier === supplierId && ret.metal === billMetal &&
    (ret.fineLeft > MILLIGRAM || (ret.labourBack && labourOwed(ret) > PAISA) || Boolean(edit?.usedReturns.includes(ret.id))));
  const creditsOf = (list: OpenReturn[], chosen: Record<string, ReturnPick>) => list
    .filter((ret) => takes(ret, chosen))
    .map((ret) => ({ id: ret.id, fine: ret.fineLeft, labour: givesLabour(ret, chosen) ? labourOwed(ret) : 0 }));
  // The fine and amount printed on the supplier's paper bill, as typed. Empty means the bill is as
  // worked out; otherwise the difference is saved as an adjustment (grams, and rupees).
  // Labour on the whole bill, in rupees, added after GST; and whether the supplier charges GST.
  const [billLabour, setBillLabour] = useState(start?.billLabour ? String(start.billLabour) : "");
  const [gst, setGst] = useState(start?.gst ?? false);
  const [paperFine, setPaperFine] = useState(() => {
    if (!start?.fineAdjustment) return "";
    return String(round3(billFigures(start.items, { standard: start.standard, rate: start.rate }).itemsFine + start.fineAdjustment));
  });
  const [paperAmt, setPaperAmt] = useState(() => {
    if (!start?.adjustment) return "";
    const was = billFigures(start.items, {
      standard: start.standard, rate: start.rate, adjustment: start.adjustment, fineAdjustment: start.fineAdjustment,
      billLabour: start.billLabour, gstPct: start.gst ? GST_PCT : null,
      returns: creditsOf(returnsOf(start.supplierId, start.metal), {}),
    });
    return String(start.rate ? was.billAmt : was.charges);
  });
  // The bill's own day, for bills entered later. Empty means today.
  const [billDate, setBillDate] = useState(start?.date ?? date ?? "");
  const [billTime, setBillTime] = useState(start?.time ?? "");

  const [isNewSupplier, setIsNewSupplier] = useState(false);
  const [newSupplierName, setNewSupplierName] = useState("");
  const [newSupplierContact, setNewSupplierContact] = useState("");

  const [items, setItems] = useState<FormItem[]>(start?.items ?? [blankItem()]);

  const handleItemChange = (index: number, field: string, value: string | number) => {
    const newItems = [...items];
    newItems[index] = { ...newItems[index], [field]: value };
    setItems(newItems);
  };

  const rate = ratePending ? null : formData.rate || null;
  const supplierReturnsHere = isNewSupplier ? [] : returnsOf(formData.supplierId, formData.metal);
  const base = { standard, rate, billLabour: Number(billLabour) || 0, gstPct: gst ? GST_PCT : null, returns: creditsOf(supplierReturnsHere, picks) };
  // As worked out from the items alone, then brought to the paper bill's totals where they are typed.
  const worked = billFigures(items, base);
  const fineAdjustment = paperFine.trim() === "" ? 0 : round3(Number(paperFine) - worked.itemsFine);
  const fineFixed = billFigures(items, { ...base, fineAdjustment });
  // With a rate the paper amount is the whole bill; without one, only what is owed in rupees.
  const amountLeewayRs = amountLeeway(rate ? fineFixed.billAmt : fineFixed.charges);
  const adjustmentAmt = paperAmt.trim() === "" ? 0 : round2(Number(paperAmt) - (rate ? fineFixed.billAmt : fineFixed.charges));
  // The same figures the server saves (lib/purchase-calc).
  const figures = billFigures(items, { ...base, adjustment: adjustmentAmt, fineAdjustment });
  const calculatedItems = figures.lines;
  const anyInShop = items.some((item) => item.inShop);

  // A new bill left half-way is kept in this browser and offered back next time (not for an edit).
  // The credit days and due date are not kept: they are chosen again.
  const kept = {
    formData, ratePending, standard, billLabour, gst, paperFine, paperAmt, billDate, billTime,
    isNewSupplier, newSupplierName, newSupplierContact, items, picks,
  };
  const draft = useBillDraft("purchase", kept, {
    enabled: !edit,
    empty: !formData.supplierId && !newSupplierName.trim() && !paperFine && !paperAmt && !billLabour && !formData.paidAmt &&
      items.every((item) => !item.itemTypeId && !item.grossWeight && !item.melting),
    // A day book head for one metal does not take a bill of the other.
    fits: (saved) => !metal || saved.formData.metal === metal,
  });
  // Fills the form from the draft. A supplier, item type or order gone since is left blank.
  const [draftDropped, setDraftDropped] = useState<string[]>([]);
  const continueDraft = () => {
    if (!draft.offer) return;
    const d = draft.offer.data;
    const dropped: string[] = [];
    const supplierOk = !d.formData.supplierId || suppliers.some((sup) => sup.id === d.formData.supplierId);
    if (!supplierOk) dropped.push("the supplier");
    const typeOk = (id: string) => itemTypes.some((it) => it.id === id && it.metal === d.formData.metal);
    const orderOk = (id?: string) => !id || orders.some((o) => o.id === id);
    const restored = d.items.map((item) => {
      const next = { ...item, id: undefined, inShop: undefined };
      if (item.itemTypeId && !typeOk(item.itemTypeId)) { next.itemTypeId = ""; dropped.push("an item type"); }
      if (!orderOk(item.orderId)) { next.orderId = undefined; dropped.push("an order"); }
      return next;
    });
    setFormData({ ...d.formData, supplierId: supplierOk ? d.formData.supplierId : "" });
    setRatePending(d.ratePending);
    setStandard(d.standard);
    setBillLabour(d.billLabour);
    setGst(d.gst);
    setPaperFine(d.paperFine);
    setPaperAmt(d.paperAmt);
    setBillDate(d.billDate);
    setBillTime(d.billTime);
    setIsNewSupplier(d.isNewSupplier);
    setNewSupplierName(d.newSupplierName);
    setNewSupplierContact(d.newSupplierContact);
    setItems(restored.length ? restored : [blankItem()]);
    setPicks(d.picks ?? {});
    setDraftDropped([...new Set(dropped)]);
    draft.accept();
  };
  const draftSummary = (() => {
    if (!draft.offer) return "";
    const d = draft.offer.data;
    const who = d.isNewSupplier ? d.newSupplierName : suppliers.find((sup) => sup.id === d.formData.supplierId)?.name;
    const filled = d.items.filter((item) => item.itemTypeId || item.grossWeight);
    const fine = billFigures(filled, { standard: d.standard, rate: null }).itemsFine;
    return [who || "No supplier yet", d.formData.metal, `${filled.length} item${filled.length === 1 ? "" : "s"}`, fine > 0 ? `${grams(fine)} fine` : null, d.billDate ? `bill date ${d.billDate}` : null]
      .filter(Boolean).join(" · ");
  })();

  const addItem = () => setItems([...items, blankItem()]);
  const removeItem = (index: number) => {
    if (items.length > 1 && !items[index].inShop) setItems(items.filter((_, i) => i !== index));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (!isNewSupplier && !formData.supplierId) return setError("Please select a supplier.");
    if (isNewSupplier && !newSupplierName) return setError("Please enter a new supplier name.");
    const untyped = items.findIndex((item) => !item.itemTypeId);
    if (untyped >= 0) return setError(`Choose the item type of item ${untyped + 1}.`);
    if (!ratePending && !(formData.rate > 0)) return setError("Enter the rate, or tick that it is not fixed yet.");
    if (edit && !reason.trim()) return setError("Write what was wrong with the bill.");
    if (billLabour.trim() !== "" && !(Number(billLabour) >= 0)) return setError("Enter the bill's labour in rupees, or leave it empty.");
    if (paperFine.trim() !== "" && !(Number(paperFine) >= 0)) return setError("Enter the fine on the paper bill in grams, or leave it empty.");
    if (paperAmt.trim() !== "" && !(Number(paperAmt) >= 0)) return setError("Enter the amount on the paper bill in rupees, or leave it empty.");
    if (Math.abs(fineAdjustment) > FINE_LEEWAY + MILLIGRAM) return setError(`The fine on the paper bill is ${grams(Math.abs(fineAdjustment))} off the items' fine; at most ${grams(FINE_LEEWAY)} is allowed. Check the items.`);
    if (Math.abs(adjustmentAmt) > amountLeewayRs + PAISA) return setError(`The amount on the paper bill is ${inr(Math.abs(adjustmentAmt))} off the worked-out amount; at most ${inr(amountLeewayRs)} (${AMOUNT_LEEWAY_PCT}%) is allowed. Check the items.`);

    setLoading(true);

    let finalSupplierId = formData.supplierId;

    if (isNewSupplier) {
      const contactVal = newSupplierContact ? newSupplierContact : undefined;
      const supRes = await createSupplier(newSupplierName, contactVal);
      if (supRes.success && supRes.data) {
        finalSupplierId = supRes.data.id;
      } else {
        setLoading(false);
        return setError(supRes.error ?? "Could not add the supplier.");
      }
    }

    const payload: PurchasePayload = {
      ...formData,
      rate,
      adjustment: adjustmentAmt,
      fineAdjustment,
      billLabour: Number(billLabour) || 0,
      gst,
      returns: supplierReturnsHere.filter((ret) => takes(ret, picks)).map((ret) => ({ id: ret.id, labourBack: givesLabour(ret, picks) })),
      date: billDate || undefined,
      time: billTime || undefined,
      ...(edit ? {} : credit),
      standard,
      supplierId: finalSupplierId,
      // inShop is the form's own; the server works it out again.
      items: items.map((item) => ({
        id: item.id, itemTypeId: item.itemTypeId, grossWeight: item.grossWeight, netWeight: item.netWeight, melting: item.melting,
        wastage: item.wastage, making: item.making, extraCharges: item.extraCharges, orderId: item.orderId || undefined,
      })),
    };

    if (edit) {
      const res = await editPurchase(edit.id, payload, reason);
      setLoading(false);
      if (!res.success) return setError(res.error ?? "Could not save the corrected bill.");
      if (res.moved.length === 0) return router.push(`/purchases/${edit.id}`);
      return setSaved(res.moved);
    }

    const res = await createPurchase(payload);
    setLoading(false);

    if (res.success) {
      draft.clear();
      if (onSaved) return onSaved();
      setSaved([]);
      setTimeout(() => {
        router.push("/purchases");
      }, 1500);
    } else {
      setError(res.error ?? "Could not save the purchase.");
    }
  };

  if (saved) {
    return (
      <Card>
        <div className="flex flex-col items-center py-10 text-center">
          <CheckCircle2 className="mb-3 h-10 w-10 text-ok" strokeWidth={1.5} />
          <h2 className="font-serif text-xl font-medium text-fg">{edit ? "Bill corrected" : "Purchase recorded"}</h2>
          {edit ? (
            <>
              <p className="mt-2 max-w-md text-sm text-fg-2">The supplier had been given more than the corrected bill comes to: {saved.join("; ")}.</p>
              <button type="button" onClick={() => router.push(`/purchases/${edit.id}`)} className={`mt-5 ${btn()}`}>Back to the bill</button>
            </>
          ) : (
            <p className="mt-1 text-sm text-fg-3">Taking you back to purchases...</p>
          )}
        </div>
      </Card>
    );
  }

  const metalOrders = orders.filter(o => o.metal === formData.metal);
  const metalTypes = itemTypes.filter((it) => it.metal === formData.metal);
  // Without a rate only the labour can be paid in rupees now; the fine waits in grams.
  const payable = rate ? figures.billAmt : figures.charges;
  const paidLater = edit?.paidLater ?? { cash: 0, fine: 0 };
  const rupeesLeft = Math.max(0, payable - formData.paidAmt - paidLater.cash - paidLater.fine * finePrice(rate, standard));
  const fineLeft = rate ? 0 : Math.max(0, figures.fine - paidLater.fine);
  const owes = rupeesLeft > PAISA || fineLeft > MILLIGRAM;

  // The bill on the left; what it comes to stays in view on the right while the items are filled in.
  return (
    <form onSubmit={handleSubmit} className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_21rem]">
      <div className="space-y-6">
        {draft.offer && <DraftBanner savedAt={draft.offer.savedAt} summary={draftSummary} onContinue={continueDraft} onDiscard={draft.discard} />}
        {draftDropped.length > 0 && (
          <Notice tone="warn">The unfinished bill was filled back. Left blank, as no longer there: {draftDropped.join(", ")}.</Notice>
        )}
        {edit?.oldFormula && (
          <Notice tone="info" title="Saved with the old fine formula">
            This bill counted its fine as weight × (melting + wastage) ÷ standard. Saved again, its fine is weight × (melting + wastage) ÷ 100, as on every new bill, and any fine already given on it is counted the same way. The bill amount stays the same.
          </Notice>
        )}
        {edit && anyInShop && (
          <Notice tone="info" title="Some items are already in stock">
            Those items stay on the bill with their type and weights. Their melting, wastage, making and extra charges can still be corrected. The supplier and metal stay as they are.
          </Notice>
        )}
        <Card title="Bill">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              {edit?.supplierLocked ? (
                <div className="space-y-1.5">
                  <span className={labelClass}>Supplier</span>
                  <p className="flex h-11 items-center gap-2 text-sm text-fg"><Lock className="h-3.5 w-3.5 text-fg-3" aria-hidden="true" />{suppliers.find((s) => s.id === formData.supplierId)?.name ?? "Supplier"}</p>
                  <p className="text-[13px] text-fg-3">{edit.supplierLocked}</p>
                </div>
              ) : (
                <SearchPicker
                  label="Supplier"
                  items={suppliers}
                  itemKey={(supplier) => supplier.id}
                  itemText={(supplier) => supplier.name ?? ""}
                  renderItem={(supplier) => (
                    <span className={`min-w-0 flex-1 truncate ${supplier.id === formData.supplierId && !isNewSupplier ? "font-medium" : ""} text-fg`}>{supplier.name}</span>
                  )}
                  onPick={(supplier) => {
                    setIsNewSupplier(false);
                    setFormData({ ...formData, supplierId: supplier.id });
                  }}
                  selected={isNewSupplier ? "New supplier" : (suppliers.find((s) => s.id === formData.supplierId)?.name ?? "")}
                  extra={edit ? undefined : {
                    label: "+ Add new supplier",
                    onPick: (typed) => {
                      setIsNewSupplier(true);
                      if (typed) setNewSupplierName(typed);
                    },
                  }}
                  placeholder="Search a supplier by name"
                  emptyText="No supplier matches."
                />
              )}
            </div>

            {isNewSupplier && (
              <>
                <Field
                  label="New supplier name"
                  type="text"
                  value={newSupplierName}
                  onChange={(e) => setNewSupplierName(e.target.value)}
                  autoFocus
                  required
                />
                <Field
                  label="Contact number (optional)"
                  type="tel"
                  value={newSupplierContact}
                  onChange={(e) => setNewSupplierContact(e.target.value)}
                />
              </>
            )}

            <Field
              label="Bill date"
              hint={edit ? "The payment made with the bill moves with it." : "Leave empty for today."}
              type="date"
              value={billDate}
              max={istDate()}
              onChange={(e) => setBillDate(e.target.value)}
              required={Boolean(edit)}
            />
            <Field
              label="Bill time"
              hint="Leave empty for the time now."
              type="time"
              value={billTime}
              onChange={(e) => setBillTime(e.target.value)}
            />
            {!metal && (
              <div className="space-y-1.5">
                <span className={labelClass}>Metal</span>
                {edit?.metalLocked ? (
                  <p className="flex h-10 items-center gap-2 text-sm text-fg"><Lock className="h-3.5 w-3.5 text-fg-3" aria-hidden="true" />{formData.metal}</p>
                ) : (
                  <Segmented
                    label="Metal"
                    className="w-full"
                    value={formData.metal}
                    onChange={(metal) => {
                      setFormData({...formData, metal});
                      setItems(items.map(item => ({ ...item, itemTypeId: "" })));
                    }}
                    options={[{ value: "Gold", label: "Gold" }, { value: "Silver", label: "Silver" }]}
                  />
                )}
              </div>
            )}
            <SelectField label="Standard" value={standard} onChange={(e) => setStandard(e.target.value as Standard)}>
              {STANDARDS.map(st => (
                <option key={st} value={st}>{st}</option>
              ))}
            </SelectField>
            <div className="space-y-2 sm:col-span-2">
              <label className="flex items-center gap-2 text-sm text-fg">
                <input type="checkbox" checked={ratePending} onChange={(e) => setRatePending(e.target.checked)} className="h-4 w-4 accent-current" />
                Rate not fixed yet
              </label>
              {ratePending ? (
                <p className="text-[13px] text-fg-3">The bill owes its fine in grams. Pay it in fine, or fix the rate when paying for it in rupees. Making and extra charges can be paid in rupees any time.</p>
              ) : (
                <NumField
                  label={`${formData.metal} rate (₹ per gram of ${standard})`}
                  type="number"
                  value={formData.rate || ''}
                  onChange={(e) => setFormData({...formData, rate: Number(e.target.value)})}
                  placeholder="e.g. 7000"
                  required
                />
              )}
            </div>
          </div>
        </Card>

        <Card title="Items">
          <div className="divide-y divide-line">
            {items.map((item, index) => (
              <div key={item.id ?? `new-${index}`} className="space-y-4 py-5 first:pt-0 last:pb-0">
                <div className="flex items-center justify-between gap-3">
                  <p className="text-sm font-medium text-fg">
                    Item {index + 1}
                    {item.inShop && <span className="ml-2 inline-flex items-center gap-1 font-normal text-fg-3"><Lock className="h-3 w-3" aria-hidden="true" />in stock</span>}
                    <span className="ml-2 font-normal text-fg-3 tabular-nums">
                      {grams(calculatedItems[index].fine)} fine · {rate ? inr(calculatedItems[index].amt) : `${inr(calculatedItems[index].labour)} making and extra`}
                    </span>
                  </p>
                  {items.length > 1 && !item.inShop && (
                    <button type="button" onClick={() => removeItem(index)} aria-label={`Remove item ${index + 1}`} title="Remove" className={`-my-1 ${iconButtonClass} hover:text-bad`}>
                      <Trash2 className="h-4 w-4" />
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
                  <div className="col-span-2">
                    {item.inShop ? (
                      <div className="space-y-1.5">
                        <span className={labelClass}>Item type</span>
                        <p className="flex h-11 items-center gap-2 text-sm text-fg"><Lock className="h-3.5 w-3.5 text-fg-3" aria-hidden="true" />{itemTypes.find((it) => it.id === item.itemTypeId)?.name ?? "Item type"}</p>
                      </div>
                    ) : (
                      <SearchPicker
                        label="Item type"
                        items={metalTypes}
                        itemKey={(type) => type.id}
                        itemText={(type) => type.name}
                        renderItem={(type) => (
                          <span className={`min-w-0 flex-1 truncate text-fg ${type.id === item.itemTypeId ? "font-medium" : ""}`}>{type.name}</span>
                        )}
                        onPick={(type) => handleItemChange(index, "itemTypeId", type.id)}
                        selected={metalTypes.find((it) => it.id === item.itemTypeId)?.name ?? ""}
                        placeholder="Search an item type"
                        emptyText={`No ${formData.metal.toLowerCase()} item type matches.`}
                      />
                    )}
                  </div>
                  <NumField
                    label="Gross weight (g)"
                    type="number"
                    step="0.001"
                    value={item.grossWeight || ''}
                    onChange={(e) => handleItemChange(index, "grossWeight", Number(e.target.value))}
                    disabled={item.inShop}
                    required
                  />
                  <NumField
                    label="Net weight (g)"
                    type="number"
                    step="0.001"
                    value={item.netWeight || ''}
                    onChange={(e) => handleItemChange(index, "netWeight", Number(e.target.value))}
                    disabled={item.inShop}
                    placeholder="Same as gross"
                  />
                  <NumField
                    label="Melting (%)"
                    type="number"
                    step="0.01"
                    value={item.melting || ''}
                    onChange={(e) => handleItemChange(index, "melting", Number(e.target.value))}
                    placeholder="e.g. 91.6"
                  />
                  <NumField
                    label="Wastage (%)"
                    type="number"
                    step="0.01"
                    value={item.wastage || ''}
                    onChange={(e) => handleItemChange(index, "wastage", Number(e.target.value))}
                    placeholder="e.g. 5"
                  />
                  <NumField
                    label="Making (₹/g)"
                    type="number"
                    step="0.01"
                    value={item.making || ''}
                    onChange={(e) => handleItemChange(index, "making", Number(e.target.value))}
                    placeholder="e.g. 400"
                  />
                  <NumField
                    label="Extra charges (₹)"
                    type="number"
                    step="0.01"
                    value={item.extraCharges || ''}
                    onChange={(e) => handleItemChange(index, "extraCharges", Number(e.target.value))}
                    placeholder="e.g. 200"
                  />
                  {metalOrders.length > 0 && !item.inShop && (
                    <SelectField
                      label="Made for order (optional)"
                      className="col-span-2"
                      value={item.orderId ?? ""}
                      onChange={(e) => handleItemChange(index, "orderId", e.target.value)}
                    >
                      <option value="">Not for an order</option>
                      {metalOrders.map(o => (
                        <option key={o.id} value={o.id}>{o.name} - {o.customerName}</option>
                      ))}
                    </SelectField>
                  )}
                </div>
              </div>
            ))}
          </div>
          <button type="button" onClick={addItem} className={`mt-5 w-full ${btn("secondary")}`}>
            <Plus className="h-4 w-4" aria-hidden="true" /> Add item
          </button>
        </Card>

        {supplierReturnsHere.length > 0 && (
          <Card title="Returned pieces to take off" hint="Sent back to this supplier earlier. Their fine comes off this bill, and GST is on what is left. What this bill cannot take stays for the next one.">
            <ul className="divide-y divide-line">
              {supplierReturnsHere.map((ret) => {
                const taken = takes(ret, picks);
                const use = figures.uses.find((u) => u.id === ret.id);
                const set = (change: ReturnPick) => setPicks({ ...picks, [ret.id]: { ...picks[ret.id], ...change } });
                return (
                  <li key={ret.id} className="space-y-2 py-3 first:pt-0 last:pb-0">
                    <label className="flex items-start gap-2 text-sm text-fg">
                      <input type="checkbox" checked={taken} onChange={(e) => set({ take: e.target.checked })} className="mt-0.5 h-4 w-4 accent-current" />
                      <span>
                        {ret.pieceName} · {grams(ret.netWeight)} returned {dateOnly(ret.date)}
                        <span className="block text-[13px] text-fg-3 tabular-nums">
                          {grams(ret.fineLeft)} fine to come
                          {taken && use && Math.abs(use.fine - ret.fineLeft) > MILLIGRAM ? ` · ${grams(use.fine)} off this bill, the rest later` : ""}
                        </span>
                      </span>
                    </label>
                    {taken && labourOwed(ret) > PAISA && (
                      <label className="flex items-center gap-2 pl-6 text-sm text-fg-2">
                        <input type="checkbox" checked={givesLabour(ret, picks)} onChange={(e) => set({ labourBack: e.target.checked })} className="h-4 w-4 accent-current" />
                        Supplier gives back its making and extra charges ({inr(labourOwed(ret))})
                      </label>
                    )}
                  </li>
                );
              })}
            </ul>
          </Card>
        )}

        <Card title="Labour and GST">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field
              label="Labour on the whole bill (₹)"
              type="number"
              step="0.01"
              min="0"
              value={billLabour}
              onChange={(e) => setBillLabour(e.target.value)}
              placeholder="e.g. 137"
              hint="Not on any one item. Added after GST."
            />
            <div className="space-y-1.5">
              <span className={labelClass}>GST</span>
              <label className="flex h-11 items-center gap-2 text-sm text-fg">
                <input type="checkbox" checked={gst} onChange={(e) => setGst(e.target.checked)} className="h-4 w-4 accent-current" />
                Supplier charges GST ({GST_PCT}%)
              </label>
              <p className="text-[13px] text-fg-3">
                {gst
                  ? rate ? `${inr(figures.gst)} on the items' amount. Paid in rupees, even when the fine is paid in bars.` : `${inr(figures.gst)} on the making for now; the GST on the fine is added when the rate is fixed.`
                  : "On the fine's value and the items' making and extra charges."}
              </p>
            </div>
          </div>
        </Card>

        <Card title="Totals on the paper bill" hint="Optional. When the supplier's bill differs a little from what the items work out to, type its totals here; the difference is kept as an adjustment, so this bill matches the paper.">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field
              label={figures.returnFine > 0 ? "Fine of the items on the paper bill (g)" : "Fine on the paper bill (g)"}
              type="number"
              step="0.001"
              min="0"
              value={paperFine}
              onChange={(e) => setPaperFine(e.target.value)}
              placeholder={worked.itemsFine.toFixed(3)}
              hint={fineAdjustment !== 0
                ? <span className={Math.abs(fineAdjustment) > FINE_LEEWAY + MILLIGRAM ? "text-bad" : undefined}>Worked out {grams(worked.itemsFine)}: adjustment {fineAdjustment < 0 ? "−" : "+"}{grams(Math.abs(fineAdjustment))} (at most ± {grams(FINE_LEEWAY)})</span>
                : `Worked out ${grams(worked.itemsFine)}. May differ by up to ± ${grams(FINE_LEEWAY)}.`}
            />
            <Field
              label={`${rate ? "Amount on the paper bill (₹)" : "Making and extra on the paper bill (₹)"}${figures.returnFine > 0 || figures.returnLabour > 0 ? ", after returns" : ""}`}
              type="number"
              step="0.01"
              min="0"
              value={paperAmt}
              onChange={(e) => setPaperAmt(e.target.value)}
              placeholder={(rate ? fineFixed.billAmt : fineFixed.charges).toFixed(2)}
              hint={adjustmentAmt !== 0
                ? <span className={Math.abs(adjustmentAmt) > amountLeewayRs + PAISA ? "text-bad" : undefined}>Worked out {inr(rate ? fineFixed.billAmt : fineFixed.charges)}: adjustment {adjustmentAmt < 0 ? "−" : "+"}{inr(Math.abs(adjustmentAmt))} (at most ± {inr(amountLeewayRs)}, {AMOUNT_LEEWAY_PCT}%)</span>
                : `Worked out ${inr(rate ? fineFixed.billAmt : fineFixed.charges)}. May differ by up to ± ${inr(amountLeewayRs)} (${AMOUNT_LEEWAY_PCT}%).${rate ? "" : " The fine waits for the rate."}`}
            />
          </div>
        </Card>

        {edit && (
          <Card title="Why it is being corrected">
            <div className="space-y-1.5">
              <label htmlFor="purchase-edit-reason" className={labelClass}>What was wrong with the bill</label>
              <textarea id="purchase-edit-reason" value={reason} onChange={(e) => setReason(e.target.value)} rows={2} required className={inputClass} placeholder="e.g. making entered as 500 instead of 450" />
              <p className="text-[13px] text-fg-3">Kept in the audit log with the bill as it was.</p>
            </div>
          </Card>
        )}
      </div>

      <aside className="lg:sticky lg:top-24">
        <Card title="Payment">
          <div className="space-y-4">
            <NumField
              label={edit ? "Paid with the bill (₹)" : "Amount paid now (₹)"}
              type="number"
              value={formData.paidAmt || ''}
              onChange={(e) => setFormData({...formData, paidAmt: Number(e.target.value)})}
              hint={!rate ? `Up to ${inr(figures.charges)} (making, labour, GST and adjustment) until the rate is fixed.` : edit ? "Changes that day's cash book." : undefined}
            />
            <SelectField label="Payment mode" value={formData.mode} onChange={(e) => setFormData({...formData, mode: e.target.value as "cash" | "online"})}>
              <option value="cash">Cash (Vault)</option>
              <option value="online">Online (Bank)</option>
            </SelectField>
            {/* The supplier's credit on what is left; nothing to ask when the bill is paid in full. An edit leaves it to the bill page. */}
            {!edit && (
              <div hidden={!owes}>
                <CreditFields baseDay={billDate || undefined} onChange={setCredit} />
              </div>
            )}

            <dl className="space-y-2 pt-1">
              {figures.lots.length > 1 && figures.lots.map((lot) => (
                <SummaryRow
                  key={`${lot.itemTypeId}|${lot.melting}|${lot.wastage}`}
                  label={`${itemTypes.find((it) => it.id === lot.itemTypeId)?.name ?? "No type"} · ${lot.melting + lot.wastage}% · item${lot.items.length > 1 ? "s" : ""} ${lot.items.map((i) => i + 1).join(", ")}`}
                  value={`${grams(lot.netWeight)} → ${grams(lot.fine)}`}
                />
              ))}
              {figures.returnFine > 0 && <SummaryRow label="Returned pieces (off)" value={`− ${grams(figures.returnFine)}`} />}
              <SummaryRow label={`Fine ${formData.metal.toLowerCase()} owed`} value={grams(figures.fine)} />
              {fineAdjustment !== 0 && <SummaryRow label="of which adjustment" value={`${fineAdjustment < 0 ? "−" : "+"} ${grams(Math.abs(fineAdjustment))}`} />}
              {figures.returnLabour > 0 && <SummaryRow label="Returned making and extra (off)" value={`− ${inr(figures.returnLabour)}`} />}
              <SummaryRow label="Making and extra charges" value={inr(figures.labour)} />
              {gst && <SummaryRow label={`GST ${GST_PCT}%${rate ? "" : " (on making, so far)"}`} value={inr(figures.gst)} />}
              {Number(billLabour) > 0 && <SummaryRow label="Labour on the bill" value={inr(Number(billLabour))} />}
              {adjustmentAmt !== 0 && <SummaryRow label={adjustmentAmt < 0 ? "Adjustment (off)" : "Adjustment (added)"} value={`${adjustmentAmt < 0 ? "−" : "+"} ${inr(Math.abs(adjustmentAmt))}`} />}
              {rate ? <SummaryRow label="Bill amount" value={inr(figures.billAmt)} strong /> : <SummaryRow label="Bill amount" value="Rate not fixed" />}
              <SummaryRow label={edit ? "Paid with the bill" : "Paid now"} value={inr(formData.paidAmt)} tone="ok" />
              {edit && (paidLater.cash > 0 || paidLater.fine > 0) && (
                <SummaryRow label="Paid later" value={[paidLater.cash > 0 ? inr(paidLater.cash) : null, paidLater.fine > 0 ? grams(paidLater.fine) : null].filter(Boolean).join(" + ")} tone="ok" />
              )}
              <SummaryRow
                label="Balance due"
                value={[fineLeft > MILLIGRAM ? grams(fineLeft) : null, rupeesLeft > PAISA || fineLeft <= MILLIGRAM ? inr(rupeesLeft) : null].filter(Boolean).join(" + ")}
                tone={owes ? "accent" : undefined}
              />
            </dl>

            {error && <p role="alert" className="text-sm text-bad">{error}</p>}
            <div className="flex flex-col gap-2 pt-1">
              <button type="submit" disabled={loading} className={btn()}>
                {loading ? "Saving..." : edit ? "Save corrected bill" : "Save purchase"}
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
