"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { inputClass, btn } from "@/lib/styles";

// Changing a new bill's date starts the bill afresh (prices follow that day's rates), so the
// date picker has to know whether anything has been entered on the bill below it.
type Filled = { current: boolean };
const BillFilledContext = createContext<Filled | null>(null);

export function BillFilledProvider({ children }: { children: ReactNode }) {
  const filledRef = useRef(false);
  return <BillFilledContext.Provider value={filledRef}>{children}</BillFilledContext.Provider>;
}

// Called by the bill form on every render with whether anything is on it. Outside a provider
// (the day book's popup, an edit) it does nothing.
export function useReportBillFilled(isFilled: boolean) {
  const filledRef = useContext(BillFilledContext);
  useEffect(() => {
    if (filledRef) filledRef.current = isFilled;
  }, [filledRef, isFilled]);
}

export function BillDateForm({ day, today }: { day: string; today: string }) {
  const filledRef = useContext(BillFilledContext);
  const router = useRouter();
  const [value, setValue] = useState(day);

  return (
    <form
      className="flex items-center gap-2"
      title="For a sale being entered later, set its date first: that day's rates are used, and changing the date clears the bill."
      onSubmit={(event) => {
        event.preventDefault();
        const next = value && value <= today ? value : today;
        if (next === day) return;
        if (filledRef?.current && !window.confirm("Changing the date will clear this bill. Continue?")) {
          setValue(day);
          return;
        }
        router.push(`?date=${next}`);
      }}
    >
      <label htmlFor="bill-date" className="text-[13px] font-medium whitespace-nowrap text-fg-2">Bill date</label>
      <input id="bill-date" name="date" type="date" value={value} max={today} onChange={(e) => setValue(e.target.value)} className={`${inputClass} w-44`} />
      <button type="submit" className={btn("secondary")}>Apply</button>
    </form>
  );
}
