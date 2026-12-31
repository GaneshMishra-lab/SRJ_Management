import type { Side } from "./types";

// The kinds of entry the rest of the app makes in the cash ledger. Each kind is written under one
// head of the day book; which one is kept in daybook_rule and can be changed in the settings.
// `head` is where a kind goes until the owner says otherwise (the head's English name and side).
// Money moving against a head's side (a refund under a sales head, say) is written as a minus line.

export type Kind = { key: string; labelMr: string; labelEn: string; head: { side: Side; nameEn: string } };

const credit = (nameEn: string) => ({ side: "credit" as const, nameEn });
const debit = (nameEn: string) => ({ side: "debit" as const, nameEn });

// A kind that is kept apart for gold and for silver.
const byMetal = (key: string, labelMr: string, labelEn: string, head: (metal: "Gold" | "Silver") => Kind["head"]): Kind[] => [
  { key: `${key}.gold`, labelMr: `${labelMr} (सोने)`, labelEn: `${labelEn} (gold)`, head: head("Gold") },
  { key: `${key}.silver`, labelMr: `${labelMr} (चांदी)`, labelEn: `${labelEn} (silver)`, head: head("Silver") },
];

export const KINDS: Kind[] = [
  // A sale bill is written in full on its own day, whatever was paid: what is left to pay goes
  // under उधारी on the नावे side, and money that comes on a later day under उधारी on the जमा side.
  ...byMetal("sale", "विक्री बिल", "Sale bill", (metal) => credit(`${metal} Sales`)),
  { key: "sale_due_received", labelMr: "विक्री बिलाची बाकी जमा", labelEn: "Sale bill dues received", head: credit("Udhari (Credit)") },
  // An order's advance is money the shop holds for the customer, as the book keeps it: under
  // सावकारी, like a customer's deposit. Spending either on a bill is a minus line there.
  ...byMetal("order", "ऑर्डरचा आगाऊ", "Order advance", () => credit("Savkari (Moneylending)")),
  ...byMetal("bullion_sell", "चोख विक्री", "Bullion sold", (metal) => credit(`${metal} Sales`)),
  { key: "repair", labelMr: "दुरुस्तीचे पैसे", labelEn: "Repair charge", head: credit("Panchurani Pethe") },
  { key: "misc_sale", labelMr: "इतर वस्तू विक्री", labelEn: "Misc item sold", head: credit("Panchurani Pethe") },
  { key: "girvi_received", labelMr: "गिरवी व्याज / मुद्दल जमा", labelEn: "Gold loan interest / principal received", head: credit("Girvi (Pledge)") },
  { key: "loan_repaid", labelMr: "उधारी परत आली", labelEn: "Loan repayment received", head: credit("Udhari (Credit)") },
  // A BC's monthly instalment. Spending the BC on a bill later is a minus line under the sale head.
  { key: "bc_instalment", labelMr: "बीसीचा हप्ता", labelEn: "BC instalment", head: credit("BC Pethe") },
  // Money the shop borrowed, and money a customer leaves with it (not against an order).
  { key: "borrow_taken", labelMr: "दुकानाने घेतलेले कर्ज", labelEn: "Money the shop borrowed", head: credit("Savkari (Moneylending)") },
  { key: "borrow_repaid", labelMr: "दुकानाने कर्ज फेडले", labelEn: "Borrowing repaid by the shop", head: credit("Savkari (Moneylending)") },
  // Old metal that was bought, melted and sold on: the selling side of the old-metal head.
  ...byMetal("langdi", "लंगडी विक्री", "Langdi sold", () => credit("Bhangare Pethe")),
  { key: "adjustment", labelMr: "रोकड दुरुस्ती", labelEn: "Cash adjustment", head: credit("Opening Cash") },

  // Buying from a supplier, and paying the bill, is written under the metal's purchase head.
  ...byMetal("supplier", "व्यापाऱ्याच्या बिलाचे पैसे", "Supplier bill payment", (metal) => debit(`${metal} Purchase`)),
  ...byMetal("supplier_return", "परत केलेल्या मालाचे पैसे", "Supplier's refund for a returned piece", (metal) => debit(`${metal} Purchase`)),
  ...byMetal("bullion_buy", "चोख खरेदी", "Bullion bought", (metal) => debit(`${metal} Purchase`)),
  // A piece a customer brought back against a new sale bill: taken in like a purchase, for the credit given.
  ...byMetal("sale_return", "ग्राहकाकडून परत आलेला माल", "Piece returned by a customer", (metal) => debit(`${metal} Purchase`)),
  ...byMetal("old", "जुने सोने / चांदी खरेदी", "Old metal bought", () => debit("Bhangare Pethe")),
  { key: "misc_purchase", labelMr: "इतर वस्तू खरेदी", labelEn: "Misc item bought", head: debit("Traders / Suppliers") },
  { key: "karigar", labelMr: "कारागिराचे पैसे", labelEn: "Karigar payment", head: debit("Traders / Suppliers") },
  { key: "expense", labelMr: "खर्च", labelEn: "Expense", head: debit("Expenses") },
  { key: "girvi_given", labelMr: "गिरवी दिली", labelEn: "Gold loan given", head: debit("Girvi (Pledge)") },
  { key: "loan_given", labelMr: "उधारी दिली", labelEn: "Loan given", head: debit("Udhari (Credit)") },
  { key: "sale_due", labelMr: "विक्री बिलाची बाकी", labelEn: "Unpaid part of a sale bill", head: debit("Udhari (Credit)") },
];
