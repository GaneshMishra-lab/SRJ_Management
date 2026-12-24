"use client";

import { useActionState, useState, useSyncExternalStore, type CSSProperties } from "react";
import { saveBookNo } from "@/app/actions/book-no";
import type { PrintBill } from "@/lib/sale-print";
import { btn, inputClass, labelClass } from "@/lib/styles";
import { BlankBook, fieldsOf, type Edits, type Field } from "./blank";

// The settings for printing onto a bill book page. The shift that makes the values land in their
// boxes belongs to this computer's printer, so it is kept in the browser, one for each book. Text
// changed for one bill is kept in the browser too, so a second copy or a reprint has it.
const EVENT = "srj-nudge";
const subscribe = (change: () => void) => {
  window.addEventListener(EVENT, change);
  return () => window.removeEventListener(EVENT, change);
};

function parse(stored: string | null): Edits {
  try {
    return stored ? (JSON.parse(stored) as Edits) : {};
  } catch {
    return {};
  }
}

export function BlankControls({ id, kind, bookNo, data }: {
  id: string; kind: "tax" | "estimate"; bookNo: string; data: PrintBill;
}) {
  const editsKey = `srj.blank.text.${id}`;
  const edits = parse(useSyncExternalStore(subscribe, () => localStorage.getItem(editsKey), () => null));
  // Only what differs from the bill is kept, so later corrections to the bill still show through.
  const change = (field: Field, value: string) => {
    const next = { ...edits };
    if (value === field.value) delete next[field.key];
    else next[field.key] = value;
    if (Object.keys(next).length) localStorage.setItem(editsKey, JSON.stringify(next));
    else localStorage.removeItem(editsKey);
    window.dispatchEvent(new Event(EVENT));
  };
  const reset = () => {
    localStorage.removeItem(editsKey);
    window.dispatchEvent(new Event(EVENT));
  };
  const changed = Object.keys(edits).length;

  const key = `srj.blank.shift.${kind}`;
  const stored = useSyncExternalStore(subscribe, () => localStorage.getItem(key), () => null);
  const [x = 0, y = 0] = (stored ?? "").split(",").map((part) => Number(part) || 0);
  const [guides, setGuides] = useState(false);
  const [state, action, pending] = useActionState(saveBookNo.bind(null, id), {} as Awaited<ReturnType<typeof saveBookNo>>);
  const move = (nx: number, ny: number) => {
    localStorage.setItem(key, `${nx},${ny}`);
    window.dispatchEvent(new Event(EVENT));
  };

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
        {state?.error && <p role="alert" className="blank-note">{state?.error}</p>}
        {state?.success && <p role="status" className="blank-note">{state?.success}</p>}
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
        <details className="blank-edit">
          <summary>Edit the text on the bill{changed ? ` (${changed} changed)` : ""}</summary>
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
          <p className="blank-note">
            Empty a box to leave it off the page. This changes only what is printed from this computer. To change a weight,
            rate or amount, edit the bill.
          </p>
          <button type="button" onClick={reset} disabled={!changed} className={btn("secondary")}>Back to the bill&apos;s own text</button>
        </details>
        <p className="blank-note">
          In the print window keep paper size A4, margins “None” and scale 100, and feed the page in the middle of the tray. A minus number moves left or up.
        </p>
      </div>
      <div className={guides ? "show-guides" : undefined} style={{ "--dx": `${x}px`, "--dy": `${y}px` } as CSSProperties}>
        <BlankBook data={data} edits={edits} />
      </div>
    </>
  );
}
