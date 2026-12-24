import { notFound } from "next/navigation";
import { billNoLabel } from "@/lib/bill-number";
import { isUuid } from "@/lib/form";
import { saleBillForPrint } from "@/lib/sale-print";
import { PrintView } from "./PrintView";

// A sale bill as the shop's bill books have it, printed whole on A5 (full.tsx) or as values only on
// a page of the book (blank.tsx). The text can be changed first (PrintView.tsx).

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
    <PrintView
      id={id} data={data} book={book} number={billNoLabel(data.bill)}
      missingFor={missing ? data.customer.id : null}
    />
  );
}
