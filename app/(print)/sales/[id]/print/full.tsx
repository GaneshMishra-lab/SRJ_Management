import Image from "next/image";
import { round2 } from "@/lib/pricing";
import type { PrintBill } from "@/lib/sale-print";
import { estimateBook } from "@/lib/shop";
import { against, type Edits, type Read } from "./fields";
import { Address, money, paginate, received, rupees, T, taxFigures } from "./shared";

// The whole bill, on plain paper. A bill with GST goes on the shop's own Tax Invoice artwork: that is
// the background, and the values are written over it, placed in the artwork's own pixels. One without
// GST is laid out after the red estimate book.

const Note = ({ text }: { text: string }) => (text ? <span className="small" style={{ display: "block" }}>{text}</span> : null);

function Cancelled({ data }: { data: PrintBill }) {
  return data.bill.cancelledAt ? <div className="stamp">CANCELLED</div> : null;
}

function TaxSheet({ data, number, children }: { data: PrintBill; number: string; children: React.ReactNode }) {
  // The artwork's frame within the soft copy, in its pixels.
  return (
    <article className="sheet tax">
      <svg viewBox="78 110 1044 1424" role="img" aria-label={`Tax Invoice ${number}`}>
        <image href="/bill-tax-invoice.svg" x={78} y={110} width={1044} height={1424} />
        {children}
      </svg>
      <Cancelled data={data} />
    </article>
  );
}

export function TaxInvoice({ data, number, read }: { data: PrintBill; number: string; read: Read }) {
  const { totals } = data;
  const { rows, gross, halfGst, total, roundOff } = taxFigures(data);
  const paid = received(data).map((_, n) => read(`paid.${n}`)).filter(Boolean);
  const pages = paginate(rows.map((row) => ({
    ...row, height: read(`${row.id}.hsn2`) || read(`${row.id}.note`) ? 56 : 36,
  })), 396);
  return pages.map((page, i) => {
    const last = i === pages.length - 1;
    return (
      <TaxSheet key={i} data={data} number={number}>
        <T x={298} y={426} max={470} bold>{read("name")}</T>
        <Address text={read("address")} first={{ x: 182, y: 474, max: 588 }} second={{ x: 104, y: 522, max: 666 }} />
        <T x={934} y={458} max={162} bold>{number}</T>
        <T x={868} y={522} max={228}>{read("date")}</T>
        <T x={298} y={588} max={380}>{read("gstin")}</T>
        <T x={910} y={587} max={192}>{read("pan")}</T>
        {page.map((row) => {
          const y = 700 + row.top;
          return (
            <g key={row.id}>
              <T x={92} y={y} max={376}>{read(`${row.id}.name`)}</T>
              <T x={92} y={y + 25} max={376} size={18}>{read(`${row.id}.note`)}</T>
              <T x={517} y={y} max={74} at="middle">{read(`${row.id}.hsn1`)}</T>
              <T x={517} y={y + 25} max={74} at="middle">{read(`${row.id}.hsn2`)}</T>
              <T x={607} y={y} max={90} at="middle">{read(`${row.id}.purity`)}</T>
              <T x={776} y={y} max={112} at="end">{row.weight}</T>
              <T x={915} y={y} max={126} at="end">{row.rate}</T>
              <T x={1108} y={y} max={176} at="end">{money(row.amt)}</T>
            </g>
          );
        })}
        {last ? (
          <>
            {paid.map((text, n) => <T key={n} x={93} y={1290 - (paid.length - 1 - n) * 29} max={376} bold>{text}</T>)}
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

export function Estimate({ data, number, read, edits }: { data: PrintBill; number: string; read: Read; edits: Edits }) {
  const { lines, misc, totals } = data;
  // Below the total: whatever went against the bill, then what is left to pay, each written as
  // "label: amount". The last is the balance.
  const all = against(data);
  const paid = all.map((_, n) => ({ text: read(`paid.${n}`), balance: n === all.length - 1 })).filter((row) => row.text);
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
        <p className="est-no">No. <span className="ink">{number}</span></p>
        <div>
          <p>Date:- <span className="ink">{read("date")}</span></p>
          <div className="est-rate">
            {/* Left blank, as on the shop's own filled bills, unless typed in. */}
            <p><span className="rl">Rate</span> <span className="ink">{read("rate")}</span></p>
            <p><span className="rl">M</span> <span className="ink">{read("m")}</span></p>
          </div>
        </div>
      </section>
      <p className="est-line">M/s. <span className="ink">{read("name")}</span></p>
      <p className="est-line">Add.- <span className="ink">{read("address")}</span></p>

      <table className="est-table">
        <colgroup><col className="c-ct" /><col /><col className="c-wt" /><col className="c-amt" /></colgroup>
        <thead>
          <tr><th>CT</th><th>PARTICULAR</th><th>NETT<br />WEIGHT</th><th>AMOUNT<br />Rs.</th></tr>
        </thead>
        <tbody>
          {lines.map((line) => (
            <tr key={line.id}>
              <td className="c">{read(`${line.id}.ct`)}</td>
              <td>{read(`${line.id}.name`)}<Note text={read(`${line.id}.note`)} /></td>
              <td className="r">{line.weight.toFixed(3)}</td>
              <td className="r">{rupees(line.amt ?? 0)}</td>
            </tr>
          ))}
          {misc.map((line) => (
            <tr key={line.id}>
              <td className="c">{read(`${line.id}.ct`)}</td>
              <td>
                {edits[`${line.id}.name`] ?? <>{line.name}<span className="small"> · {line.qty} {line.unit ?? ""} @ {money(line.unitPrice)}</span></>}
                <Note text={read(`${line.id}.note`)} />
              </td>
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
          {paid.map(({ text, balance }, n) => {
            const cut = text.lastIndexOf(": ");
            const amount = cut < 0 ? "" : text.slice(cut + 2);
            return (
              <tr key={n} className={balance ? "total" : undefined}>
                <td className="blank" />
                <td colSpan={2} className="tl">{cut < 0 ? text : text.slice(0, cut)}</td>
                <td className="r">{amount && !balance ? `− ${amount}` : amount}</td>
              </tr>
            );
          })}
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
