// The figures of a supplier's purchase bill, shared by the form (to show them) and the server (to
// save them), so both always agree. A bill owes two things:
//   fine, in grams of the bill's standard: net weight × (melting + wastage)% for each item
//   labour, in rupees: net weight × making per gram, plus extra charges, for each item
// It can be paid all in rupees (fine × rate + labour), in fine with the labour paid in rupees, or
// a mix. Rupees go to labour first; only rupees beyond the labour pay for fine, at the bill's rate,
// so the rate is needed only then. No browser or server-only imports here.
import { grams, inr } from "@/lib/format";
import { round2, round3 } from "@/lib/pricing";
import { STANDARD_PURITY, type Standard } from "@/lib/standards";

export type BillLine = {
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

export function lineFigures(line: BillLine, standard: Standard, rate: number | null) {
  const netWeight = line.netWeight || line.grossWeight;
  const fine = (netWeight * ((line.melting || 0) + (line.wastage || 0))) / STANDARD_PURITY[standard];
  const labour = netWeight * (line.making || 0) + (line.extraCharges || 0);
  // Priced on the fine to the milligram, as the bill is.
  return { netWeight, fine, labour, amt: round2(round3(fine) * (rate ?? 0) + labour) };
}

// The bill's adjustment (minus for a round-off or discount, plus for a charge) is in rupees and
// counted with the labour: `charges` is the two together, all that is owed in rupees but the fine.
export function billFigures(lines: BillLine[], standard: Standard, rate: number | null, adjustment = 0) {
  const each = lines.map((line) => lineFigures(line, standard, rate));
  const fine = round3(each.reduce((sum, line) => sum + line.fine, 0));
  const labour = round2(each.reduce((sum, line) => sum + line.labour, 0));
  const charges = round2(labour + (adjustment || 0));
  return { lines: each, fine, labour, charges, billAmt: round2(charges + fine * (rate ?? 0)) };
}

export type BillState = {
  rate: number | null;
  fine: number | null;
  labour: number | null;
  adjustment?: number | null;
  finePaid: number | null;
  billAmt: number | null;
  paidAmt: number | null;
};

// Where a bill stands. cash is every rupee paid on it (cash, online, return credit, loan money);
// it is paidAmt less the fine paid valued at the rate. `labour` here is making and extra charges
// with the bill's adjustment: what rupees pay first. `making` and `adjustment` are its two parts.
export function billPosition(b: BillState) {
  const rate = b.rate && b.rate > 0 ? b.rate : null;
  const fine = b.fine ?? 0;
  const making = b.labour ?? 0;
  const adjustment = b.adjustment ?? 0;
  const labour = round2(making + adjustment);
  const finePaid = b.finePaid ?? 0;
  const cash = round2((b.paidAmt ?? 0) - finePaid * (rate ?? 0));
  const labourLeft = round2(Math.max(0, labour - cash));
  // Rupees beyond the labour paid for fine, at the rate.
  const fineByCash = rate ? Math.max(0, cash - labour) / rate : 0;
  const gramsLeft = round3(fine - finePaid - fineByCash);
  // With a rate, all that is owed in rupees; without, only the labour (the fine is still in grams).
  const rupeesDue = rate ? round2((b.billAmt ?? 0) - (b.paidAmt ?? 0)) : round2(labour - cash);
  const open = rupeesDue > PAISA || gramsLeft > MILLIGRAM;
  return { rate, ratePending: rate === null, fine, making, adjustment, labour, finePaid, cash, labourLeft, gramsLeft, rupeesDue, open };
}

export type BillPosition = ReturnType<typeof billPosition>;

// How a bill's balance is said in a list: "₹ 5,300.00" with a rate, "4.360 g + ₹ 5,300.00" without.
export function dueText(p: BillPosition) {
  if (!p.open) return inr(0);
  if (p.rate) return inr(p.rupeesDue);
  const parts = [p.gramsLeft > MILLIGRAM ? grams(p.gramsLeft) : null, p.labourLeft > PAISA ? inr(p.labourLeft) : null];
  return parts.filter(Boolean).join(" + ");
}
