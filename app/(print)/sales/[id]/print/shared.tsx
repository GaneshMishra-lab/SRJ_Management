import { grams, istDate, parseDbDate } from "@/lib/format";
import { round2 } from "@/lib/pricing";
import type { PrintBill } from "@/lib/sale-print";
import { HSN } from "@/lib/shop";

// What both ways of printing a bill share: the whole bill on plain paper, and only the values on a
// blank page of the shop's bill book.

// Amounts as written on paper: Indian grouping, no rupee sign, paise only when there are any.
export const money = (n: number | null | undefined) =>
  (n ?? 0).toLocaleString("en-IN", { minimumFractionDigits: Number.isInteger(n ?? 0) ? 0 : 2, maximumFractionDigits: 2 });
export const rupees = (n: number) => (Number.isInteger(n) ? `${money(n)}/-` : money(n));
export const day = (value: string | null) => {
  if (!value) return "";
  const [y, m, d] = istDate(parseDbDate(value)).split("-");
  return `${d}/${m}/${y}`;
};
type Line = PrintBill["lines"][number];
// Gold is written in carats, by the shop's own meltings: 76 is 18ct, 84 is 20ct, 92 is 22ct (each
// with the hallmark figure just under it). Another melting is written as it is. Silver is left blank.
export const CARATS = [[75, 76, "18ct"], [83.3, 84, "20ct"], [91.6, 92, "22ct"], [99.5, 100, "24ct"]] as const;
export const carat = (line: Line) => {
  if (line.metal !== "Gold" || !line.melting) return "";
  return CARATS.find(([from, to]) => line.melting >= from && line.melting <= to)?.[2] ?? `${round2(line.melting)}%`;
};
// "Silver Payal"; a type already named after its metal is not doubled.
export const itemName = (line: Line) => {
  const name = line.typeName ?? "Ornament";
  return line.metal && !name.toLowerCase().startsWith(line.metal.toLowerCase()) ? `${line.metal} ${name}` : name;
};
export const isCoin = (line: Line) => /coin|biscuit|bar\b/i.test(line.typeName ?? "");
// What the bill was paid with, summed by kind, e.g. "Cash - 28,200". Old metal is named with its
// weight; its rows come in the order its payments were written.
export const PAID_AS: Record<string, string> = {
  cash: "Cash", online: "Online", old_item: "Old metal", bc: "BC", lend: "Money held", order_advance: "Advance", return: "Returned pieces",
};
export function received(data: PrintBill) {
  const oldMetal = [...data.oldMetal];
  const sums = new Map<string, number>();
  for (const payment of data.payments) {
    if (!payment.amt) continue;
    const old = payment.mode === "old_item" ? oldMetal.shift() : undefined;
    const as = old ? `Old ${old.metal?.toLowerCase() ?? "metal"} ${grams(old.weight)}` : PAID_AS[payment.mode ?? ""] ?? "Paid";
    sums.set(as, round2((sums.get(as) ?? 0) + payment.amt));
  }
  return [...sums].map(([as, amt]) => `${as} - ${money(amt)}`);
}

// The full rate per gram, making included. It keeps its paise when a whole rate would not give the
// amount.
export function fullRate(line: Line, exact: number) {
  if (!(line.weight > 0)) return 0;
  const rate = exact / line.weight;
  return Math.abs(Math.round(rate) * line.weight - exact) < 1 ? Math.round(rate) : round2(rate);
}

const SIZE = 22;
const widthOf = (text: string, size: number) => text.length * size * 0.56;

// One value on the artwork. A text too long for its place is written smaller.
export function T({ x, y, max, at = "start", size = SIZE, bold, children }: {
  x: number; y: number; max: number; at?: "start" | "middle" | "end"; size?: number; bold?: boolean; children: string;
}) {
  const fit = Math.min(size, (size * max) / Math.max(1, widthOf(children, size)));
  return <text x={x} y={y} fontSize={fit} textAnchor={at} fontWeight={bold ? 700 : 500}>{children}</text>;
}

// The address over its two ruled lines, the first starting after the word "Address".
export function Address({ text, first, second, from = SIZE, least = 13, step = 1 }: {
  text: string; first: { x: number; y: number; max: number }; second: { x: number; y: number; max: number };
  from?: number; least?: number; step?: number;
}) {
  const words = text.split(" ");
  for (let size = from; ; size -= step) {
    let n = 0;
    while (n < words.length && widthOf(words.slice(0, n + 1).join(" "), size) <= first.max) n++;
    const rest = words.slice(n).join(" ");
    if (widthOf(rest, size) <= second.max || size <= least) {
      return (
        <>
          <T {...first} size={size}>{words.slice(0, n).join(" ")}</T>
          <T {...second} size={size}>{rest}</T>
        </>
      );
    }
  }
}

// Rows set down the page from the top of the table; what does not fit goes on another sheet.
export function paginate<R extends { height: number }>(rows: R[], room: number) {
  const pages: (R & { top: number })[][] = [[]];
  let top = 0;
  for (const row of rows) {
    if (top + row.height > room && pages[pages.length - 1].length > 0) {
      pages.push([]);
      top = 0;
    }
    pages[pages.length - 1].push({ ...row, top });
    top += row.height;
  }
  return pages;
}

// What went against an estimate, named as a customer would read it.
export const AGAINST: Record<string, string> = {
  cash: "Paid (cash)",
  online: "Paid (online)",
  old_item: "Old metal taken",
  bc: "From BC",
  lend: "From money held",
  order_advance: "Advance",
  return: "Returned pieces",
};

export function taxFigures({ lines, misc, totals }: PrintBill) {
  // Written in whole rupees like the paper book, with what that leaves in the round-off row, so the
  // net is always the bill's own total. A discount of a rupee or more is named in that row.
  const rows = [
    ...lines.map((line) => {
      const exact = (line.metalValue ?? 0) + (line.makingAmt ?? 0);
      const coin = isCoin(line);
      // Coins and biscuits are not jewellery: their HSN is left to be written in.
      const hsn = coin ? [] : line.metal === "Gold" ? HSN.Gold : HSN.other;
      return {
        id: line.id, name: coin ? itemName(line) : `${line.metal ?? ""} Ornaments`.trim(), hsn, purity: carat(line),
        weight: line.weight.toFixed(3), rate: money(fullRate(line, exact)), amt: Math.round(exact), height: hsn.length > 1 ? 56 : 36,
      };
    }),
    ...misc.map((line) => ({
      id: line.id, name: `${line.name ?? "Item"} · ${line.qty} ${line.unit ?? ""}`.trim(), hsn: [] as string[], purity: "", weight: "",
      rate: money(line.unitPrice), amt: Math.round(line.amt), height: 36,
    })),
  ];
  const gross = rows.reduce((sum, row) => sum + row.amt, 0);
  const halfGst = Math.round((totals.sgst + totals.cgst) / 2);
  const total = gross + 2 * halfGst;
  const roundOff = round2(totals.net - total);
  return { rows, gross, halfGst, total, roundOff };
}
