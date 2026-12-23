import { UserError } from "@/lib/form";

// What a customer's printed bills carry about them, checked the same way wherever it is entered
// (the customer's page and the sale form). A field left out is not touched; an empty one is cleared.
export type BillDetails = { address?: string; gstin?: string; pan?: string };

const GSTIN = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const PAN = /^[A-Z]{5}\d{4}[A-Z]$/;

export function parseBillDetails(details: BillDetails | undefined) {
  const out: { address?: string | null; gstin?: string | null; pan?: string | null } = {};
  if (details?.address !== undefined) out.address = details.address.trim().replace(/\s+/g, " ") || null;
  if (details?.gstin !== undefined) out.gstin = details.gstin.toUpperCase().replace(/\s/g, "") || null;
  if (details?.pan !== undefined) out.pan = details.pan.toUpperCase().replace(/\s/g, "") || null;
  if (out.gstin && !GSTIN.test(out.gstin)) throw new UserError("A GST No. is 15 letters and digits, like 27ABCDE1234F1Z5.");
  if (out.pan && !PAN.test(out.pan)) throw new UserError("A PAN is 10 letters and digits, like ABCDE1234F.");
  return out;
}
