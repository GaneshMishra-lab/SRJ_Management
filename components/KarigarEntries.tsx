import Link from "next/link";
import { removeKarigarEntry } from "@/app/actions/karigar";
import { RemoveButton } from "@/components/controls";
import { DataTable, linkClass } from "@/components/ui";
import type { karigarEntry } from "@/db/schema/sales";
import { dateOnly, grams, inr } from "@/lib/format";
import { mayCorrect } from "@/lib/ledger";

type Entry = typeof karigarEntry.$inferSelect;

function describe(row: Entry) {
  if (row.type === "job") {
    const metal = row.weight ? `${grams(row.weight)} ${row.metal} at ${row.melting}${row.wastage ? ` + ${row.wastage}` : ""}%` : "Charges";
    const charges = [row.making ? `making ${inr(row.making)}/g` : null, row.extra ? `extra ${inr(row.extra)}` : null].filter(Boolean).join(", ");
    return [row.note, metal, charges].filter(Boolean).join(" · ");
  }
  const what = {
    fine: `Gave ${grams(row.weight)} ${row.metal} ${row.standard}`,
    langdi: `Gave ${grams(row.weight)} ${row.metal} langdi`,
    metal_cash: `Paid ${inr(row.amt)} (${row.mode}) for ${grams(row.weight)} ${row.metal} at ${inr(row.rate)}/g`,
    labour_cash: `Paid ${inr(row.amt)} (${row.mode}) for labour`,
    opening: "Opening balance",
  }[row.type] ?? row.type;
  return [what, row.note].filter(Boolean).join(" · ");
}

const signed = (value: number, show: (value: number) => string) => (value === 0 ? "-" : `${value > 0 ? "+" : "−"} ${show(Math.abs(value))}`);

export function KarigarEntries({ rows, role, empty }: { rows: Entry[]; role: string; empty: string }) {
  return (
    <DataTable
      head={["Date", "Entry", "Fine", "Labour", ""]}
      right={[2, 3]}
      empty={empty}
      rows={rows.map((row) => [
        dateOnly(row.date),
        <span key="e" className="whitespace-normal">
          {describe(row)}
          {row.repair && <> · <Link href={`/repairs/${row.repair}`} className={linkClass}>repair</Link></>}
        </span>,
        signed(row.fine, (value) => `${grams(value)} ${row.metal} (${row.standard})`),
        signed(row.labour, inr),
        mayCorrect(role, row.date) ? <RemoveButton key="r" action={removeKarigarEntry.bind(null, row.id)} label="Remove this entry" /> : null,
      ])}
    />
  );
}
