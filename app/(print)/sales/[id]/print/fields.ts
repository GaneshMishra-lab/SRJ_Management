import { round2 } from "@/lib/pricing";
import type { PrintBill } from "@/lib/sale-print";
import { AGAINST, carat, day, itemName, money, received, rupees, taxFigures } from "./shared";

// The text on a printed bill can be changed before printing, to add or take off a detail: each value has
// a key, and what was typed for it stands in place of what the bill says. Weights and money are not
// among them: those are changed on the bill itself, so the page and the books agree.
export type Edits = Record<string, string>;
export type Field = { key: string; label: string; value: string };
export type FieldGroup = { title: string; fields: Field[] };

const field = (key: string, label: string, value = ""): Field => ({ key, label, value });

// What went against an estimate, then what is left.
export function against(data: PrintBill) {
  const oldMetal = [...data.oldMetal];
  const texts = data.payments.filter((payment) => (payment.amt ?? 0) > 0).map((payment) => {
    const old = payment.mode === "old_item" ? oldMetal.shift() : undefined;
    const label = old ? `Old ${old.metal?.toLowerCase() ?? "metal"} ${old.weight?.toFixed(3)} g @ ${round2(old.melting ?? 0)}%` : AGAINST[payment.mode ?? ""] ?? "Paid";
    return `${label}: ${money(payment.amt)}`;
  });
  if (texts.length > 0) texts.push(`Balance: ${rupees(data.totals.due)}`);
  return texts;
}

export const estimateRows = ({ lines, misc }: PrintBill) => [
  ...lines.map((line) => ({ id: line.id, ct: carat(line), name: itemName(line), weight: line.weight.toFixed(3), amt: rupees(line.amt ?? 0) })),
  ...misc.map((line) => ({
    id: line.id, ct: "", name: `${line.name ?? "Item"} · ${line.qty} ${line.unit ?? ""}`.trim(), weight: "", amt: rupees(line.amt),
  })),
];

// Every value that can be changed, grouped as the panel shows them.
export function fieldsOf(data: PrintBill): FieldGroup[] {
  const { bill, customer } = data;
  const tax = Boolean(bill.gstPct);
  const name = customer.name ?? "";
  const header: Field[] = [
    field("name", "Name", tax || !customer.contact ? name : `${name} (${customer.contact})`),
    field("address", "Address", customer.address ?? ""),
    field("date", "Date", day(bill.date)),
    ...(tax
      ? [field("gstin", "Purchaser GST No.", customer.gstin ?? ""), field("pan", "PAN No.", customer.pan ?? "")]
      : [field("rate", "Rate box"), field("m", "M box")]),
  ];
  const items = tax
    ? taxFigures(data).rows.map((row, n) => ({
        title: `Item ${n + 1}`,
        fields: [
          field(`${row.id}.name`, "Description", row.name),
          field(`${row.id}.note`, "Extra line under it"),
          field(`${row.id}.hsn1`, "HSN, first line", row.hsn[0]),
          field(`${row.id}.hsn2`, "HSN, second line", row.hsn[1]),
          field(`${row.id}.purity`, "Purity", row.purity),
        ],
      }))
    : estimateRows(data).map((row, n) => ({
        title: `Item ${n + 1}`,
        fields: [
          field(`${row.id}.name`, "Particular", row.name),
          field(`${row.id}.note`, "Extra line under it"),
          field(`${row.id}.ct`, "CT", row.ct),
        ],
      }));
  const paid = tax ? received(data) : against(data);
  const payments = paid.length ? [{ title: "Payments", fields: paid.map((text, n) => field(`paid.${n}`, `Line ${n + 1}`, text)) }] : [];
  return [{ title: "Customer", fields: header }, ...items, ...payments];
}

export type Read = (key: string) => string;

// What a key reads as: the text typed for it, else the bill's own.
export function reader(data: PrintBill, edits: Edits): Read {
  const values = new Map(fieldsOf(data).flatMap((group) => group.fields.map((f) => [f.key, f.value])));
  return (key) => edits[key] ?? values.get(key) ?? "";
}
