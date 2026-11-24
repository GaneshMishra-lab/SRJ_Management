"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { createPurchase, createSupplier, editPurchase, PurchasePayload } from "@/app/actions/purchases";
import { Plus, Trash2, CheckCircle2, Lock } from "lucide-react";
import { NumField, Segmented } from "@/components/controls";
import { CreditFields } from "@/components/CreditFields";
import type { Credit } from "@/components/CreditFields";
import { Card, Field, Notice, SelectField, SummaryRow } from "@/components/ui";
import { btn, iconButtonClass, inputClass, labelClass } from "@/lib/styles";
import { grams, inr, istDate } from "@/lib/format";
import { billFigures, MILLIGRAM, PAISA } from "@/lib/purchase-calc";
import { STANDARDS, Standard } from "@/lib/standards";

type Supplier = { id: string; name: string | null };
type ItemType = { id: string; name: string; metal: string | null };
type OpenOrder = { id: string; name: string | null; metal: string | null; customerName: string | null };

// An item as the form holds it. `inShop` is set for an item of a saved bill that is already
// labelled or in loose stock: its type and weights are locked and it cannot be removed.
type FormItem = PurchasePayload["items"][number] & { inShop?: boolean };

// A saved bill opened for correction (owner only).
export type PurchaseEdit = {
  id: string;
  initial: {
    supplierId: string;
    metal: "Gold" | "Silver";
    standard: Standard;
    rate: number | null;
    adjustment: number;
    date: string; // YYYY-MM-DD
    time: string; // HH:MM
    paidAmt: number; // paid along with the bill
    mode: "cash" | "online";
    items: FormItem[];
  };
  // Why the supplier cannot change, if it cannot: items in stock, or money set against their accounts.
  supplierLocked: string | null;
  metalLocked: boolean;
  // Paid later than the bill, in rupees and in fine (in the bill's standard); these stay as they are.
  paidLater: { cash: number; fine: number };
};

const blankItem = (): FormItem => ({ itemTypeId: "", grossWeight: 0, netWeight: 0, melting: 0, wastage: 0, making: 0, extraCharges: 0 });

export function PurchaseForm({
  suppliers,
  itemTypes,
  orders,
  date,
  metal,
  onSaved,
  onCancel,
  edit,
}: {
  suppliers: Supplier[];
  itemTypes: ItemType[];
  orders: OpenOrder[];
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
  // Rupees on the whole bill, as typed: "-180" for a round-off or discount, "250" for a charge.
  const [adjustment, setAdjustment] = useState(start?.adjustment ? String(start.adjustment) : "");
  const adjustmentAmt = Number(adjustment) || 0;

  const [standard, setStandard] = useState<Standard>(start?.standard ?? "995");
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
  // The same figures the server saves (lib/purchase-calc).
  const figures = billFigures(items, standard, rate, adjustmentAmt);
  const calculatedItems = figures.lines;
  const anyInShop = items.some((item) => item.inShop);

  const addItem = () => setItems([...items, blankItem()]);
  const removeItem = (index: number) => {
    if (items.length > 1 && !items[index].inShop) setItems(items.filter((_, i) => i !== index));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (!isNewSupplier && !formData.supplierId) return setError("Please select a supplier.");
    if (isNewSupplier && !newSupplierName) return setError("Please enter a new supplier name.");
    if (!ratePending && !(formData.rate > 0)) return setError("Enter the rate, or tick that it is not fixed yet.");
    if (edit && !reason.trim()) return setError("Write what was wrong with the bill.");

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
  // Without a rate only the labour can be paid in rupees now; the fine waits in grams.
  const payable = rate ? figures.billAmt : figures.charges;
  const paidLater = edit?.paidLater ?? { cash: 0, fine: 0 };
  const rupeesLeft = Math.max(0, payable - formData.paidAmt - paidLater.cash - (rate ? paidLater.fine * rate : 0));
  const fineLeft = rate ? 0 : Math.max(0, figures.fine - paidLater.fine);
  const owes = rupeesLeft > PAISA || fineLeft > MILLIGRAM;

  // The bill on the left; what it comes to stays in view on the right while the items are filled in.
  return (
    <form onSubmit={handleSubmit} className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_21rem]">
      <div className="space-y-6">
        {edit && anyInShop && (
          <Notice tone="info" title="Some items are already in stock">
            Those items stay on the bill with their type and weights. Their melting, wastage, making and extra charges can still be corrected. The supplier and metal stay as they are.
          </Notice>
        )}
        <Card title="Bill">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <SelectField
              label="Supplier"
              className="sm:col-span-2"
              value={isNewSupplier ? "new" : formData.supplierId}
              onChange={(e) => {
                if (e.target.value === "new") {
                  setIsNewSupplier(true);
                } else {
                  setIsNewSupplier(false);
                  setFormData({...formData, supplierId: e.target.value});
                }
              }}
              disabled={Boolean(edit?.supplierLocked)}
              hint={edit?.supplierLocked ?? undefined}
              required={!isNewSupplier}
            >
              <option value="">Select a supplier...</option>
              {suppliers.map(s => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
              {!edit && <option value="new">+ Add new supplier</option>}
            </SelectField>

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
                  label={`${formData.metal} rate (₹ per gram fine)`}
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

        <Card
          title="Items"
          action={
            <button type="button" onClick={addItem} className={btn("secondary", "sm")}>
              <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add item
            </button>
          }
        >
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
                  <SelectField
                    label="Item type"
                    className="col-span-2"
                    value={item.itemTypeId}
                    onChange={(e) => handleItemChange(index, "itemTypeId", e.target.value)}
                    disabled={item.inShop}
                    required
                  >
                    <option value="">Select item type</option>
                    {itemTypes.filter(it => it.metal === formData.metal).map(it => (
                      <option key={it.id} value={it.id}>{it.name}</option>
                    ))}
                  </SelectField>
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
            <Field
              label="Adjustment (₹)"
              type="number"
              step="0.01"
              value={adjustment}
              onChange={(e) => setAdjustment(e.target.value)}
              placeholder="e.g. -180"
              hint="On the whole bill: minus for a round-off or discount, plus for a charge."
            />
            <NumField
              label={edit ? "Paid with the bill (₹)" : "Amount paid now (₹)"}
              type="number"
              value={formData.paidAmt || ''}
              onChange={(e) => setFormData({...formData, paidAmt: Number(e.target.value)})}
              hint={!rate ? `Up to the making and extra charges${adjustmentAmt ? " with the adjustment" : ""}, ${inr(figures.charges)}, until the rate is fixed.` : edit ? "Changes that day's cash book." : undefined}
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
              <SummaryRow label={`Fine ${formData.metal.toLowerCase()} owed`} value={grams(figures.fine)} />
              <SummaryRow label="Making and extra charges" value={inr(figures.labour)} />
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
