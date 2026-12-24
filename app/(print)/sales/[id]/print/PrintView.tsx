"use client";

import { Pencil, X } from "lucide-react";
import Link from "next/link";
import { useActionState, useState, useSyncExternalStore, type CSSProperties } from "react";
import { saveBookNo } from "@/app/actions/book-no";
import { PrintButton } from "@/components/PrintButton";
import type { PrintBill } from "@/lib/sale-print";
import { btn, inputClass, labelClass } from "@/lib/styles";
import { BlankBook } from "./blank";
import { fieldsOf, reader, type Edits, type Field } from "./fields";
import { Estimate, TaxInvoice } from "./full";

// The print page: the toolbar, the sheet, and two things kept in the browser. The shift that makes
// values land in their boxes on a book page belongs to this computer's printer, one for each book.
// Text changed for a bill is kept too, so a second copy or a reprint has it; both ways of printing
// show the same changes.
const EVENT = "srj-print";
const subscribe = (change: () => void) => {
  window.addEventListener(EVENT, change);
  return () => window.removeEventListener(EVENT, change);
};
const useStored = (key: string) => useSyncExternalStore(subscribe, () => localStorage.getItem(key), () => null);
function store(key: string, value: string | null) {
  if (value === null) localStorage.removeItem(key);
  else localStorage.setItem(key, value);
  window.dispatchEvent(new Event(EVENT));
}

function parse(stored: string | null): Edits {
  try {
    return stored ? (JSON.parse(stored) as Edits) : {};
  } catch {
    return {};
  }
}

export function PrintView({ id, data, book, number, missingFor }: {
  id: string; data: PrintBill; book: boolean; number: string; missingFor: string | null;
}) {
  const tax = Boolean(data.bill.gstPct);
  const editsKey = `srj.blank.text.${id}`;
  const edits = parse(useStored(editsKey));
  const read = reader(data, edits);
  const [editing, setEditing] = useState(false);
  const changed = Object.keys(edits).length;
  // Only what differs from the bill is kept, so later corrections to the bill still show through.
  const change = (field: Field, value: string) => {
    const next = { ...edits };
    if (value === field.value) delete next[field.key];
    else next[field.key] = value;
    store(editsKey, Object.keys(next).length ? JSON.stringify(next) : null);
  };

  return (
    <>
      <div className="print-toolbar">
        <Link href={`/sales/${id}`} className={btn("secondary")}>Back to bill</Link>
        <p>
          {tax ? "Tax Invoice" : "Estimate"} {number} ·{" "}
          {book ? `values only, on the ${tax ? "18 × 24" : "14.2 × 20.2"} cm book page.` : "prints on A5."}
          {changed > 0 && " Text changed."}
          {missingFor && (
            <> Customer&apos;s address, GSTIN and PAN are blank: <Link href={`/parties/${missingFor}`}>add them</Link>.</>
          )}
        </p>
        <Link href={book ? `/sales/${id}/print` : `/sales/${id}/print?on=book`} className={btn("secondary")}>
          {book ? "Full bill" : "On blank book page"}
        </Link>
        <PrintButton />
        <button
          type="button" onClick={() => setEditing(!editing)} aria-expanded={editing}
          aria-label="Edit the text on the bill" title="Edit the text on the bill" className={btn("secondary")}
        >
          <Pencil className="h-4 w-4" aria-hidden />
        </button>
      </div>

      {editing && (
        <aside className="edit-panel" aria-label="Edit the text on the bill">
          <div className="edit-head">
            <h2>Edit the text</h2>
            <button type="button" onClick={() => setEditing(false)} aria-label="Close" className={btn("secondary")}>
              <X className="h-4 w-4" aria-hidden />
            </button>
          </div>
          {fieldsOf(data).map((group) => (
            <fieldset key={group.title}>
              <legend>{group.title}</legend>
              {group.fields.map((field) => (
                <label key={field.key} className={labelClass}>
                  {field.label}
                  <input value={edits[field.key] ?? field.value} onChange={(e) => change(field, e.target.value)} className={inputClass} />
                </label>
              ))}
            </fieldset>
          ))}
          <p>
            Empty a box to leave it off. This changes only what is printed from this computer. To change a weight, rate or
            amount, edit the bill.
          </p>
          <button type="button" onClick={() => store(editsKey, null)} disabled={!changed} className={btn("secondary")}>
            Back to the bill&apos;s own text
          </button>
        </aside>
      )}

      {book ? (
        <BookSettings id={id} kind={tax ? "tax" : "estimate"} bookNo={data.bill.bookNo ?? ""}>
          <BlankBook data={data} read={read} />
        </BookSettings>
      ) : tax ? <TaxInvoice data={data} number={number} read={read} />
        : <Estimate data={data} number={number} read={read} edits={edits} />}
    </>
  );
}

// For printing onto a page of the bill book: its number, the shift and the test print.
function BookSettings({ id, kind, bookNo, children }: {
  id: string; kind: "tax" | "estimate"; bookNo: string; children: React.ReactNode;
}) {
  const key = `srj.blank.shift.${kind}`;
  const [x = 0, y = 0] = (useStored(key) ?? "").split(",").map((part) => Number(part) || 0);
  const [guides, setGuides] = useState(false);
  const [state, action, pending] = useActionState(saveBookNo.bind(null, id), {} as Awaited<ReturnType<typeof saveBookNo>>);
  const move = (nx: number, ny: number) => store(key, `${nx},${ny}`);

  return (
    <>
      <div className="blank-controls">
        <form action={action} className="blank-row">
          <label className={labelClass}>
            Number printed on the page
            <input name="bookNo" defaultValue={bookNo} maxLength={20} className={inputClass} placeholder="e.g. 074" />
          </label>
          <button type="submit" disabled={pending} className={btn("secondary")}>Save number</button>
          <label className="blank-check"><input type="checkbox" name="anyway" /> use it even if another bill has it</label>
        </form>
        {state?.error && <p role="alert" className="blank-note">{state.error}</p>}
        {state?.success && <p role="status" className="blank-note">{state.success}</p>}
        <div className="blank-row">
          <label className={labelClass}>
            Move right (mm)
            <input type="number" step="0.5" value={x} onChange={(e) => move(Number(e.target.value), y)} className={inputClass} />
          </label>
          <label className={labelClass}>
            Move down (mm)
            <input type="number" step="0.5" value={y} onChange={(e) => move(x, Number(e.target.value))} className={inputClass} />
          </label>
          <label className="blank-check">
            <input type="checkbox" checked={guides} onChange={(e) => setGuides(e.target.checked)} /> Test print: also print the box lines
          </label>
        </div>
        <p className="blank-note">
          In the print window keep paper size A4, margins “None” and scale 100, and feed the page in the middle of the tray.
          A minus number moves left or up.
        </p>
      </div>
      <div className={guides ? "show-guides" : undefined} style={{ "--dx": `${x}px`, "--dy": `${y}px` } as CSSProperties}>
        {children}
      </div>
    </>
  );
}
