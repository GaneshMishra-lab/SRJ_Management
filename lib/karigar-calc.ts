import { round2, round3 } from "@/lib/pricing";
import { STANDARD_PURITY, Standard } from "@/lib/standards";

// What a karigar says a job took, worked out as a purchase bill works out a piece:
// fine = weight × (melting + wastage) ÷ standard; labour = making per gram × weight + extra charges.
export const jobFine = (weight: number, melting: number, wastage: number, standard: Standard) =>
  round3((weight * (melting + wastage)) / STANDARD_PURITY[standard]);

export const jobLabour = (weight: number, making: number, extra: number) => round2(weight * making + extra);

// The usual melting of each carat, to start the form from.
export const CARATS = [
  { label: "22ct", melting: 91.6 },
  { label: "20ct", melting: 83.3 },
  { label: "18ct", melting: 75 },
  { label: "14ct", melting: 58.5 },
];
