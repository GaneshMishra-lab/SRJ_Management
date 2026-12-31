// The figures of a supplier's purchase bill, shared by the form (to show them) and the server (to
// save them), so both always agree. A bill owes two things:
//   fine, in grams: net weight × (melting + wastage) ÷ 100 for each item, whatever the standard
//   labour, in rupees: net weight × making per gram, plus extra charges, for each item
// The standard is the bar the rate is quoted for, so a gram of that fine costs rate × 100 ÷ standard.
// Bills saved before 2026-12-03 counted their fine in grams of the standard instead (÷ standard,
// priced at the rate); `finePure: false` keeps them as they were until they are edited.
// It can be paid all in rupees (fine × rate + labour), in fine with the labour paid in rupees, or
// a mix. Rupees go to labour first; only rupees beyond the labour pay for fine, at the bill's rate,
// so the rate is needed only then. No browser or server-only imports here.
import { grams, inr } from "@/lib/format";
import { round2, round3 } from "@/lib/pricing";
import { STANDARD_PURITY, type Standard } from "@/lib/standards";

const standardOf = (value: string | null): Standard => (value && value in STANDARD_PURITY ? (value as Standard) : "995");

export type BillLine = {
  itemTypeId?: string; // items of one type, melting and wastage are weighed together for their fine
  grossWeight: number;
  netWeight: number; // 0 means the same as gross
  melting: number;
  wastage: number;
  making: number; // ₹ per gram of net weight
  extraCharges: number;
};

// Below these, a balance counts as nothing: half a paisa, half a milligram.
export const PAISA = 0.005;
export const MILLIGRAM = 0.0005;

// How far the totals typed from a supplier's paper bill may differ from what the items work out to.
export const FINE_LEEWAY = 0.05; // grams
export const AMOUNT_LEEWAY_PCT = 10; // of the worked-out amount
// The rupees the paper amount may differ by: AMOUNT_LEEWAY_PCT of what the bill works out to.
export const amountLeeway = (worked: number) => round2((Math.abs(worked) * AMOUNT_LEEWAY_PCT) / 100);

// The standard a bill's fine is counted in: pure metal ("100"), or for an older bill its own standard.
export const fineStandard = (standard: Standard, finePure: boolean): Standard => (finePure ? "100" : standard);

// Rupees for one gram of the bill's fine: the rate is per gram of the standard's bar.
export function finePrice(rate: number | null, standard: Standard, finePure = true) {
  if (!rate) return 0;
  return (rate * STANDARD_PURITY[fineStandard(standard, finePure)]) / STANDARD_PURITY[standard];
}

export function lineFigures(line: BillLine, standard: Standard, rate: number | null, finePure = true) {
  const netWeight = line.netWeight || line.grossWeight;
  // Each line's fine to the milligram, as printed on the bill, so the lines add up to the total.
  const fine = round3((netWeight * ((line.melting || 0) + (line.wastage || 0))) / STANDARD_PURITY[fineStandard(standard, finePure)]);
  const labour = netWeight * (line.making || 0) + (line.extraCharges || 0);
  return { netWeight, fine, labour, amt: round2(fine * finePrice(rate, standard, finePure) + labour) };
}

// What a bill owes in rupees besides its fine, worked out the same way everywhere:
//   GST: gstPct of the items' amount (the fine at its price, and the items' making and extra
//        charges). Always owed in rupees: fine paid in bars clears grams, never the GST. Without a
//        rate, the GST on the fine is not known yet and only that on the making is counted.
//   bill labour: rupees on the whole bill, added after GST and carrying none.
//   adjustment: rupees bringing the bill to the paper one, last of all.
// `charges` is these with the making: all that rupees pay first.
export function rupeeCharges(o: { fine: number; price: number; making: number; billLabour?: number | null; gstPct?: number | null; adjustment?: number | null }) {
  const gst = o.gstPct ? round2(((o.fine * o.price + o.making) * o.gstPct) / 100) : 0;
  const charges = round2(o.making + (o.billLabour ?? 0) + gst + (o.adjustment ?? 0));
  return { gst, charges };
}

export type BillOptions = {
  standard: Standard;
  rate: number | null;
  adjustment?: number; // rupees, minus for a round-off or discount, plus for a charge
  fineAdjustment?: number; // grams, counted in the fine
  billLabour?: number; // rupees on the whole bill, after GST
  gstPct?: number | null; // null or 0 for a bill without GST
  finePure?: boolean;
  returns?: ReturnCredit[]; // pieces sent back earlier that are taken off this bill, oldest first
};

// What is still to come to the shop for one returned piece.
export type ReturnCredit = { id: string; fine: number; labour: number };

// Takes returns off a bill in the order given: as much fine as the bill has, and as much labour as
// its items' making and extra charges come to. What does not fit stays for a later bill.
export function takeReturns(returns: ReturnCredit[], fine: number, labour: number) {
  let fineRoom = Math.max(0, fine);
  let labourRoom = Math.max(0, labour);
  const uses = returns.map((ret) => {
    const use = { id: ret.id, fine: round3(Math.min(ret.fine, fineRoom)), labour: round2(Math.min(ret.labour, labourRoom)) };
    fineRoom = round3(fineRoom - use.fine);
    labourRoom = round2(labourRoom - use.labour);
    return use;
  }).filter((use) => use.fine > MILLIGRAM || use.labour > PAISA);
  return {
    uses,
    fine: round3(uses.reduce((sum, use) => sum + use.fine, 0)),
    labour: round2(uses.reduce((sum, use) => sum + use.labour, 0)),
  };
}

// The bill from its items. Items of the same type, melting and wastage are one lot: their net
// weights are added and the lot's fine is worked out and rounded to the milligram once, as the
// supplier does (sum of net × (melting + wastage) %). Each line's own fine is only shown.
// Two adjustments bring it in line with the supplier's paper bill: `adjustment` in rupees and
// `fineAdjustment` in grams. `itemsFine` is the fine of the items alone, `labour` their making
// and extra charges. `fine` and `labour` are what the bill owes: the returned pieces
// (`returnFine`, `returnLabour`) are already off, so GST is on what is left.
export function billFigures(lines: BillLine[], o: BillOptions) {
  const finePure = o.finePure ?? true;
  const each = lines.map((line) => lineFigures(line, o.standard, o.rate, finePure));
  const groups = new Map<string, { itemTypeId: string; melting: number; wastage: number; netWeight: number; items: number[]; fine: number }>();
  lines.forEach((line, index) => {
    const melting = line.melting || 0;
    const wastage = line.wastage || 0;
    const key = `${line.itemTypeId ?? ""}|${melting}|${wastage}`;
    const group = groups.get(key) ?? { itemTypeId: line.itemTypeId ?? "", melting, wastage, netWeight: 0, items: [], fine: 0 };
    group.netWeight += each[index].netWeight;
    group.items.push(index);
    groups.set(key, group);
  });
  const lots = [...groups.values()].map((group) => ({
    ...group,
    netWeight: round3(group.netWeight),
    fine: round3((group.netWeight * (group.melting + group.wastage)) / STANDARD_PURITY[fineStandard(o.standard, finePure)]),
  }));
  const itemsFine = round3(lots.reduce((sum, lot) => sum + lot.fine, 0));
  const billed = round3(itemsFine + (o.fineAdjustment || 0));
  const itemsLabour = round2(each.reduce((sum, line) => sum + line.labour, 0));
  const back = takeReturns(o.returns ?? [], billed, itemsLabour);
  const fine = round3(billed - back.fine);
  const labour = round2(itemsLabour - back.labour);
  const price = finePrice(o.rate, o.standard, finePure);
  const { gst, charges } = rupeeCharges({ fine, price, making: labour, billLabour: o.billLabour, gstPct: o.gstPct, adjustment: o.adjustment });
  return { lines: each, lots, itemsFine, fine, labour, uses: back.uses, returnFine: back.fine, returnLabour: back.labour, gst, charges, billAmt: round2(charges + fine * price) };
}

export type BillState = {
  standard: string | null;
  finePure: boolean;
  rate: number | null;
  fine: number | null;
  labour: number | null;
  billLabour: number | null;
  gstPct: number | null;
  adjustment?: number | null;
  finePaid: number | null;
  billAmt: number | null;
  paidAmt: number | null;
};

// Where a bill stands. cash is every rupee paid on it (cash, online, return credit, loan money);
// it is paidAmt less the fine paid valued at the rate. `labour` here is all that rupees pay first:
// making and extra charges, GST, the bill's labour and its adjustment (rupeeCharges).
export function billPosition(b: BillState) {
  const rate = b.rate && b.rate > 0 ? b.rate : null;
  // Rupees for a gram of the bill's fine.
  const price = finePrice(rate, standardOf(b.standard), b.finePure);
  const fine = b.fine ?? 0;
  const making = b.labour ?? 0;
  const billLabour = b.billLabour ?? 0;
  const adjustment = b.adjustment ?? 0;
  const { gst, charges: labour } = rupeeCharges({ fine, price, making, billLabour, gstPct: b.gstPct, adjustment });
  const finePaid = b.finePaid ?? 0;
  const cash = round2((b.paidAmt ?? 0) - finePaid * price);
  const labourLeft = round2(Math.max(0, labour - cash));
  // Rupees beyond the labour paid for fine, at the rate.
  const fineByCash = rate ? Math.max(0, cash - labour) / price : 0;
  const gramsLeft = round3(fine - finePaid - fineByCash);
  // With a rate, all that is owed in rupees; without, only the labour (the fine is still in grams).
  const rupeesDue = rate ? round2((b.billAmt ?? 0) - (b.paidAmt ?? 0)) : round2(labour - cash);
  const open = rupeesDue > PAISA || gramsLeft > MILLIGRAM;
  return { rate, price, ratePending: rate === null, fine, making, billLabour, gst, gstPct: b.gstPct ?? 0, adjustment, labour, finePaid, cash, labourLeft, gramsLeft, rupeesDue, open };
}

export type BillPosition = ReturnType<typeof billPosition>;

// How a bill's balance is said in a list: "₹ 5,300.00" with a rate, "4.360 g + ₹ 5,300.00" without.
export function dueText(p: BillPosition) {
  if (!p.open) return inr(0);
  if (p.rate) return inr(p.rupeesDue);
  const parts = [p.gramsLeft > MILLIGRAM ? grams(p.gramsLeft) : null, p.labourLeft > PAISA ? inr(p.labourLeft) : null];
  return parts.filter(Boolean).join(" + ");
}
