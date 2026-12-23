import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PrintButton } from "@/components/PrintButton";
import { billNoLabel } from "@/lib/bill-number";
import { isUuid } from "@/lib/form";
import { grams, istDate, parseDbDate } from "@/lib/format";
import { round2 } from "@/lib/pricing";
import { saleBillForPrint, type PrintBill } from "@/lib/sale-print";
import { estimateBook, HSN } from "@/lib/shop";
import { btn } from "@/lib/styles";

// A sale bill as the shop's bill books have it. A bill with GST goes on the shop's own Tax Invoice
// artwork: that is the background, and the values are written over it, placed in the artwork's own
// pixels. One without GST is laid out after the red estimate book. Printed on A5, or saved as PDF
// from the print dialog.

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return { title: `Bill ${id.slice(0, 8)} · print` };
}

// Amounts as written on paper: Indian grouping, no rupee sign, paise only when there are any.
const money = (n: number | null | undefined) =>
  (n ?? 0).toLocaleString("en-IN", { minimumFractionDigits: Number.isInteger(n ?? 0) ? 0 : 2, maximumFractionDigits: 2 });
const rupees = (n: number) => (Number.isInteger(n) ? `${money(n)}/-` : money(n));
const day = (value: string | null) => {
  if (!value) return "";
  const [y, m, d] = istDate(parseDbDate(value)).split("-");
  return `${d}/${m}/${y}`;
};
type Line = PrintBill["lines"][number];
// Gold is written in carats, by the shop's own meltings: 76 is 18ct, 84 is 20ct, 92 is 22ct (each
// with the hallmark figure just under it). Another melting is written as it is. Silver is left blank.
const CARATS = [[75, 76, "18ct"], [83.3, 84, "20ct"], [91.6, 92, "22ct"], [99.5, 100, "24ct"]] as const;
const carat = (line: Line) => {
  if (line.metal !== "Gold" || !line.melting) return "";
  return CARATS.find(([from, to]) => line.melting >= from && line.melting <= to)?.[2] ?? `${round2(line.melting)}%`;
};
// "Silver Payal"; a type already named after its metal is not doubled.
const itemName = (line: Line) => {
  const name = line.typeName ?? "Ornament";
  return line.metal && !name.toLowerCase().startsWith(line.metal.toLowerCase()) ? `${line.metal} ${name}` : name;
};
const isCoin = (line: Line) => /coin|biscuit|bar\b/i.test(line.typeName ?? "");
// What the bill was paid with, summed by kind, e.g. "Cash - 28,200". Old metal is named with its
// weight; its rows come in the order its payments were written.
const PAID_AS: Record<string, string> = {
  cash: "Cash", online: "Online", old_item: "Old metal", bc: "BC", lend: "Money held", order_advance: "Advance", return: "Returned pieces",
};
function received(data: PrintBill) {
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
function fullRate(line: Line, exact: number) {
  if (!(line.weight > 0)) return 0;
  const rate = exact / line.weight;
  return Math.abs(Math.round(rate) * line.weight - exact) < 1 ? Math.round(rate) : round2(rate);
}

export default async function PrintSaleBill({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const data = await saleBillForPrint(id);
  if (!data) notFound();
  const tax = Boolean(data.bill.gstPct);
  const missing = tax && data.customer.id && !(data.customer.address || data.customer.gstin || data.customer.pan);

  return (
    <>
      <div className="print-toolbar">
        <Link href={`/sales/${id}`} className={btn("secondary")}>Back to bill</Link>
        <p>
          {tax ? "Tax Invoice" : "Estimate"} {billNoLabel(data.bill)} · prints on A5.
          {missing && (
            <> Customer&apos;s address, GSTIN and PAN are blank: <Link href={`/parties/${data.customer.id}`}>add them</Link>.</>
          )}
        </p>
        <PrintButton />
      </div>
      {tax ? <TaxInvoice data={data} /> : <Estimate data={data} />}
    </>
  );
}

const SIZE = 22;
const widthOf = (text: string, size: number) => text.length * size * 0.56;

// One value on the artwork. A text too long for its place is written smaller.
function T({ x, y, max, at = "start", size = SIZE, bold, children }: {
  x: number; y: number; max: number; at?: "start" | "middle" | "end"; size?: number; bold?: boolean; children: string;
}) {
  const fit = Math.min(size, (size * max) / Math.max(1, widthOf(children, size)));
  return <text x={x} y={y} fontSize={fit} textAnchor={at} fontWeight={bold ? 700 : 500}>{children}</text>;
}

// The address over its two ruled lines, the first starting after the word "Address".
function Address({ text, first, second }: { text: string; first: { x: number; y: number; max: number }; second: { x: number; y: number; max: number } }) {
  const words = text.split(" ");
  for (let size = SIZE; ; size--) {
    let n = 0;
    while (n < words.length && widthOf(words.slice(0, n + 1).join(" "), size) <= first.max) n++;
    const rest = words.slice(n).join(" ");
    if (widthOf(rest, size) <= second.max || size <= 13) {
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
function paginate<R extends { height: number }>(rows: R[], room: number) {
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

function Cancelled({ data }: { data: PrintBill }) {
  return data.bill.cancelledAt ? <div className="stamp">CANCELLED</div> : null;
}

function TaxSheet({ data, children }: { data: PrintBill; children: React.ReactNode }) {
  // The artwork's frame within the soft copy, in its pixels.
  return (
    <article className="sheet tax">
      <svg viewBox="78 110 1044 1424" role="img" aria-label={`Tax Invoice ${billNoLabel(data.bill)}`}>
        <image href="/bill-tax-invoice.svg" x={78} y={110} width={1044} height={1424} />
        {children}
      </svg>
      <Cancelled data={data} />
    </article>
  );
}

function TaxInvoice({ data }: { data: PrintBill }) {
  const { bill, customer, lines, misc, totals } = data;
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
  const paid = received(data);
  const pages = paginate(rows, 396);
  return pages.map((page, i) => {
    const last = i === pages.length - 1;
    return (
      <TaxSheet key={i} data={data}>
        <T x={298} y={426} max={470} bold>{customer.name ?? ""}</T>
        <Address text={customer.address ?? ""} first={{ x: 182, y: 474, max: 588 }} second={{ x: 104, y: 522, max: 666 }} />
        <T x={934} y={458} max={162} bold>{billNoLabel(bill)}</T>
        <T x={868} y={522} max={228}>{day(bill.date)}</T>
        <T x={298} y={588} max={380}>{customer.gstin ?? ""}</T>
        <T x={910} y={587} max={192}>{customer.pan ?? ""}</T>
        {page.map((row) => {
          const y = 700 + row.top;
          return (
            <g key={row.id}>
              <T x={92} y={y} max={376}>{row.name}</T>
              {row.hsn.map((part, n) => <T key={part} x={517} y={y + n * 25} max={74} at="middle">{part}</T>)}
              <T x={607} y={y} max={90} at="middle">{row.purity}</T>
              <T x={776} y={y} max={112} at="end">{row.weight}</T>
              <T x={915} y={y} max={126} at="end">{row.rate}</T>
              <T x={1108} y={y} max={176} at="end">{money(row.amt)}</T>
            </g>
          );
        })}
        {last ? (
          <>
            {paid.map((text, n) => <T key={text} x={93} y={1290 - (paid.length - 1 - n) * 29} max={376} bold>{text}</T>)}
            {[gross, halfGst, halfGst, total].map((amt, n) => <T key={n} x={1108} y={1103 + n * 50} max={176} at="end">{money(amt)}</T>)}
            {totals.discount >= 1 && (
              <>
                <rect x={660} y={1274} width={260} height={44} fill="#fff" />
                <T x={668} y={1302} max={248}>Discount / Round off</T>
              </>
            )}
            <T x={1108} y={1303} max={176} at="end">{roundOff ? `${roundOff > 0 ? "+" : "−"} ${money(Math.abs(roundOff))}` : ""}</T>
            <T x={1108} y={1353} max={176} at="end" bold>{money(totals.net)}</T>
          </>
        ) : <T x={93} y={1290} max={376}>{`Continued on sheet ${i + 2}`}</T>}
      </TaxSheet>
    );
  });
}

// What went against an estimate, named as a customer would read it.
const AGAINST: Record<string, string> = {
  cash: "Paid (cash)",
  online: "Paid (online)",
  old_item: "Old metal taken",
  bc: "From BC",
  lend: "From money held",
  order_advance: "Advance",
  return: "Returned pieces",
};

function Estimate({ data }: { data: PrintBill }) {
  const { bill, customer, lines, misc, totals } = data;
  // Below the total: whatever went against the bill, then what is left to pay.
  // Old metal is named with its weight; its rows come in the order the payments were written.
  const oldMetal = [...data.oldMetal];
  const against = data.payments.filter((payment) => (payment.amt ?? 0) > 0).map((payment) => {
    const old = payment.mode === "old_item" ? oldMetal.shift() : undefined;
    return {
      amt: payment.amt,
      label: old ? `Old ${old.metal?.toLowerCase() ?? "metal"} ${grams(old.weight)} @ ${round2(old.melting ?? 0)}%` : AGAINST[payment.mode ?? ""] ?? "Paid",
    };
  });
  return (
    <article className="sheet est">
      <Cancelled data={data} />
      <header className="est-head">
        <p className="invocation">{estimateBook.invocation}</p>
        <div className="est-brand">
          <div className="est-mark">
            <Image src="/bill-ornament.svg" alt="" width={1893} height={483} className="est-ornament" priority />
            <Image src="/bill-logo.svg" alt="" width={1009} height={1304} className="est-logo" priority />
          </div>
          <div>
            <p className="est-name">SHRI RAM JEWELLERS</p>
            <p className="est-tag"><span>{estimateBook.tagline}</span></p>
            <p className="est-spec">{estimateBook.speciality}</p>
            <p className="est-phones">{estimateBook.phones}</p>
          </div>
        </div>
        <p className="est-addr">{estimateBook.address}</p>
      </header>

      <section className="est-meta">
        <p className="est-no">No. <span className="ink">{billNoLabel(bill)}</span></p>
        <div>
          <p>Date:- <span className="ink">{day(bill.date)}</span></p>
          <div className="est-rate">
            {/* Left blank, as on the shop's own filled bills. */}
            <p><span className="rl">Rate</span></p>
            <p><span className="rl">M</span></p>
          </div>
        </div>
      </section>
      <p className="est-line">M/s. <span className="ink">{customer.name ?? ""}{customer.contact ? ` (${customer.contact})` : ""}</span></p>
      <p className="est-line">Add.- <span className="ink">{customer.address ?? ""}</span></p>

      <table className="est-table">
        <colgroup><col className="c-ct" /><col /><col className="c-wt" /><col className="c-amt" /></colgroup>
        <thead>
          <tr><th>CT</th><th>PARTICULAR</th><th>NETT<br />WEIGHT</th><th>AMOUNT<br />Rs.</th></tr>
        </thead>
        <tbody>
          {lines.map((line) => (
            <tr key={line.id}>
              <td className="c">{carat(line)}</td>
              <td>{itemName(line)}</td>
              <td className="r">{line.weight.toFixed(3)}</td>
              <td className="r">{rupees(line.amt ?? 0)}</td>
            </tr>
          ))}
          {misc.map((line) => (
            <tr key={line.id}>
              <td />
              <td>{line.name}<span className="small"> · {line.qty} {line.unit ?? ""} @ {money(line.unitPrice)}</span></td>
              <td />
              <td className="r">{rupees(line.amt)}</td>
            </tr>
          ))}
          <tr className="filler"><td /><td /><td /><td /></tr>
        </tbody>
        <tfoot>
          {totals.discount > 0 && (
            <>
              <tr><td className="blank" /><td colSpan={2} className="tl">Amount</td><td className="r">{money(round2(totals.net + totals.discount))}</td></tr>
              <tr><td className="blank" /><td colSpan={2} className="tl">Discount</td><td className="r">− {money(totals.discount)}</td></tr>
            </>
          )}
          <tr className="total"><td className="blank" /><td colSpan={2} className="tl">Total</td><td className="r">{rupees(totals.net)}</td></tr>
          {against.map((payment, i) => (
            <tr key={i}><td className="blank" /><td colSpan={2} className="tl">{payment.label}</td><td className="r">− {money(payment.amt)}</td></tr>
          ))}
          {against.length > 0 && (
            <tr className="total"><td className="blank" /><td colSpan={2} className="tl">Balance</td><td className="r">{rupees(totals.due)}</td></tr>
          )}
        </tfoot>
      </table>

      <footer className="est-foot">
        <p>{estimateBook.closed}</p>
        <div className="for">
          <p>For {estimateBook.signFor}</p>
          <p className="proprietor">Proprietor</p>
        </div>
      </footer>
    </article>
  );
}
