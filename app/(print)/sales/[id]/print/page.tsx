import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PrintButton } from "@/components/PrintButton";
import { billNoLabel } from "@/lib/bill-number";
import { isUuid } from "@/lib/form";
import { grams } from "@/lib/format";
import { round2 } from "@/lib/pricing";
import { saleBillForPrint, type PrintBill } from "@/lib/sale-print";
import { estimateBook } from "@/lib/shop";
import { btn } from "@/lib/styles";
import { BlankControls } from "./BlankControls";
import { Address, AGAINST, carat, day, itemName, money, paginate, received, rupees, T, taxFigures } from "./shared";

// A sale bill as the shop's bill books have it. A bill with GST goes on the shop's own Tax Invoice
// artwork: that is the background, and the values are written over it, placed in the artwork's own
// pixels. One without GST is laid out after the red estimate book. Printed on A5, or saved as PDF
// from the print dialog.

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return { title: `Bill ${id.slice(0, 8)} · print` };
}

export default async function PrintSaleBill({ params, searchParams }: {
  params: Promise<{ id: string }>; searchParams: Promise<{ on?: string }>;
}) {
  const { id } = await params;
  // "book": only the values, for a blank page of the bill book put in the printer.
  const book = (await searchParams).on === "book";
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
          {tax ? "Tax Invoice" : "Estimate"} {billNoLabel(data.bill)} ·{" "}
          {book ? `values only, on the ${tax ? "18 × 24" : "14.2 × 20.2"} cm book page.` : "prints on A5."}
          {missing && (
            <> Customer&apos;s address, GSTIN and PAN are blank: <Link href={`/parties/${data.customer.id}`}>add them</Link>.</>
          )}
        </p>
        <Link href={book ? `/sales/${id}/print` : `/sales/${id}/print?on=book`} className={btn("secondary")}>
          {book ? "Full bill" : "On blank book page"}
        </Link>
        <PrintButton />
      </div>
      {book ? (
        <BlankControls id={id} kind={tax ? "tax" : "estimate"} bookNo={data.bill.bookNo ?? ""} data={data} />
      ) : tax ? <TaxInvoice data={data} /> : <Estimate data={data} />}
    </>
  );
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
  const { bill, customer, totals } = data;
  const { rows, gross, halfGst, total, roundOff } = taxFigures(data);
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
