import type { PrintBill } from "@/lib/sale-print";
import { against, estimateRows, type Read } from "./fields";
import { Address, money, paginate, received, rupees, T, taxFigures } from "./shared";

// Only the values, for a blank page of the shop's bill book: the form itself is already on the
// paper. All positions are millimetres from the page's top left, read off photos of the blank pages
// (2026-12-24) straightened to their measured sizes. The grey lines repeat the form's own ruled
// lines, to line a test print up against a page; they are not printed otherwise.

const TEXT = 3.4;
type TextProps = Omit<Parameters<typeof T>[0], "size"> & { size?: number };
const V = ({ size = TEXT, ...props }: TextProps) => <T size={size} {...props} />;

function Page({ data, width, height, guides, fit, children }: {
  data: PrintBill; width: number; height: number; guides: string; fit?: string; children: React.ReactNode;
}) {
  return (
    <article className="sheet blank" style={{ width: `${width}mm`, height: `${height - 0.5}mm` }}>
      <svg viewBox={`0 0 ${width} ${height - 0.5}`} role="img" aria-label="Values for the bill book page">
        <g className="nudge"><g transform={fit}>
          <path className="guide" d={guides} />
          {data.bill.cancelledAt && <text x={width / 2} y={height / 2} fontSize={16} textAnchor="middle" fontWeight={800}>CANCELLED</text>}
          {children}
        </g></g>
      </svg>
    </article>
  );
}

const TAX_GUIDES =
  // purchaser, address, invoice no., date, GST no. and PAN lines
  "M39 57.8H115 M20.5 65.5H115 M8.3 73H115 M139.5 62.9H165.3 M128.8 72.8H165 M39 83.8H100.8 M135 83H166.5 " +
  // the table and its totals
  "M5.8 86.5H168.6V207H5.8Z M5.8 95.2H168.6 M68.6 86.5V207 M81.4 86.5V207 M96.9 86.5V207 M116.6 86.5V158.5 M138.3 86.5V207 " +
  "M96.9 158.5H168.6 M96.9 166.5H168.6 M96.9 174.5H168.6 M96.9 182.3H168.6 M96.9 190.5H168.6 M96.9 198.3H168.6";

function BlankTax({ data, read }: { data: PrintBill; read: Read }) {
  const { rows, gross, halfGst, total, roundOff } = taxFigures(data);
  const paid = received(data).map((_, n) => read(`paid.${n}`)).filter(Boolean);
  const pages = paginate(rows.map((row) => ({
    ...row, height: read(`${row.id}.hsn2`) || read(`${row.id}.note`) ? 9 : 5.5,
  })), 52);
  return pages.map((page, i) => (
    <Page key={i} data={data} width={180} height={240} guides={TAX_GUIDES}>
      <V x={40} y={56.8} max={74} bold>{read("name")}</V>
      <Address text={read("address")} from={TEXT} least={2.2} step={0.2}
        first={{ x: 21.5, y: 64.5, max: 93 }} second={{ x: 9, y: 72, max: 105 }} />
      {/* No invoice number: the book's pages have their own printed. */}
      <V x={130} y={71.8} max={34}>{read("date")}</V>
      <V x={40} y={82.8} max={60}>{read("gstin")}</V>
      <V x={136} y={82} max={30}>{read("pan")}</V>
      {page.map((row) => {
        const y = 102.5 + row.top;
        return (
          <g key={row.id}>
            <V x={8} y={y} max={59}>{read(`${row.id}.name`)}</V>
            <V x={8} y={y + 3.8} max={59} size={2.9}>{read(`${row.id}.note`)}</V>
            <V x={75} y={y} max={11.5} at="middle">{read(`${row.id}.hsn1`)}</V>
            <V x={75} y={y + 3.8} max={11.5} at="middle">{read(`${row.id}.hsn2`)}</V>
            <V x={89.2} y={y} max={14} at="middle">{read(`${row.id}.purity`)}</V>
            <V x={115.3} y={y} max={17} at="end">{row.weight}</V>
            <V x={137} y={y} max={19} at="end">{row.rate}</V>
            <V x={167} y={y} max={27} at="end">{money(row.amt)}</V>
          </g>
        );
      })}
      {i === pages.length - 1 ? (
        <>
          {paid.map((text, n) => <V key={n} x={8} y={193 - (paid.length - 1 - n) * 4.6} max={59} bold>{text}</V>)}
          {[gross, halfGst, halfGst, total].map((amt, n) => (
            <V key={n} x={167} y={[163.8, 171.8, 179.7, 187.7][n]} max={27} at="end">{money(amt)}</V>
          ))}
          {data.totals.discount >= 1 && <V x={98} y={195.5} max={13} size={2.3}>incl. disc.</V>}
          <V x={167} y={195.5} max={27} at="end">{roundOff ? `${roundOff > 0 ? "+" : "−"} ${money(Math.abs(roundOff))}` : ""}</V>
          <V x={167} y={203.5} max={27} at="end" bold>{money(data.totals.net)}</V>
        </>
      ) : <V x={8} y={193} max={59}>{`Continued on page ${i + 2}`}</V>}
    </Page>
  ));
}

const ESTIMATE_GUIDES =
  // date, M/s. and address lines
  "M101 46.5H128 M19 64.7H130.5 M20.6 72.4H130.5 " +
  // the table
  "M8 75H130.6V171H8Z M8 84H130.6 M20.4 75V171 M80.6 75V171 M104.5 75V171 M80.6 161H130.6";

// On paper the values of this form came out a little further apart than the positions above, most of
// all down the page (measured on the second test print, 2026-12-24); drawn closer by as much.
const ESTIMATE_FIT = "matrix(0.983 0 0 0.956 -0.8 6.7)";

function BlankEstimate({ data, read }: { data: PrintBill; read: Read }) {
  const { totals } = data;
  const paid = against(data).map((_, n) => read(`paid.${n}`)).filter(Boolean);
  const pages = paginate(
    estimateRows(data).map((row) => ({ ...row, height: read(`${row.id}.note`) ? 10.5 : 6 })),
    totals.discount > 0 ? 60 : 72,
  );
  return pages.map((page, i) => (
    <Page key={i} data={data} width={142} height={202} guides={ESTIMATE_GUIDES} fit={ESTIMATE_FIT}>
      <V x={102} y={45.5} max={27}>{read("date")}</V>
      <V x={127} y={52.5} max={14} at="end">{read("rate")}</V>
      <V x={127} y={58.5} max={14} at="end">{read("m")}</V>
      <V x={21} y={63.7} max={108} bold>{read("name")}</V>
      <V x={22} y={71.4} max={107}>{read("address")}</V>
      {page.map((row) => {
        const y = 90 + row.top;
        return (
          <g key={row.id}>
            <V x={14.2} y={y} max={11} at="middle">{read(`${row.id}.ct`)}</V>
            <V x={22.5} y={y} max={57}>{read(`${row.id}.name`)}</V>
            <V x={22.5} y={y + 4.2} max={57} size={2.9}>{read(`${row.id}.note`)}</V>
            <V x={103} y={y} max={21} at="end">{row.weight}</V>
            <V x={129} y={y} max={23} at="end">{row.amt}</V>
          </g>
        );
      })}
      {i === pages.length - 1 ? (
        <>
          {totals.discount > 0 && (
            <>
              <V x={103} y={152} max={22} at="end">Amount</V>
              <V x={129} y={152} max={23} at="end">{money(totals.net + totals.discount)}</V>
              <V x={103} y={158} max={22} at="end">Discount</V>
              <V x={129} y={158} max={23} at="end">{`− ${money(totals.discount)}`}</V>
            </>
          )}
          <V x={129} y={167.5} max={23} at="end" size={4} bold>{rupees(totals.net)}</V>
          {paid.map((text, n) => <V key={n} x={11} y={181 + n * 4} max={66} size={3}>{text}</V>)}
        </>
      ) : <V x={22.5} y={158} max={57}>{`Continued on page ${i + 2}`}</V>}
    </Page>
  ));
}

export function BlankBook({ data, read }: { data: PrintBill; read: Read }) {
  const tax = Boolean(data.bill.gstPct);
  return (
    <>
      {/* Laid out for A4, the printer's own paper setting, with the book page at the top centre: the
          printer feeds a narrower sheet down its middle, so that is where the page passes. */}
      <style>{"@page { size: A4 portrait; margin: 0; }"}</style>
      {tax ? <BlankTax data={data} read={read} /> : <BlankEstimate data={data} read={read} />}
    </>
  );
}
