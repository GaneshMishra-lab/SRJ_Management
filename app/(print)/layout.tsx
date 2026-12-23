import "./print.css";
import { getCurrentUser } from "@/lib/dal";

// Pages made to be printed: no sidebar or banners, only the sheet and a small toolbar.
export default async function PrintLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  await getCurrentUser();
  return <div className="print-root">{children}</div>;
}
