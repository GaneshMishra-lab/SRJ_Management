"use client";

import { Printer } from "lucide-react";
import { btn } from "@/lib/styles";

export function PrintButton() {
  return (
    <button type="button" onClick={() => window.print()} className={btn("primary")}>
      <Printer className="h-4 w-4" aria-hidden /> Print
    </button>
  );
}
