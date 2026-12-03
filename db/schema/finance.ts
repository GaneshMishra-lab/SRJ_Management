import { auditTimestamps, date, integer, pct, pgTable, pgView, rupees, text, timestamp, uuid } from "./shared";
import { sql } from "drizzle-orm";

import { entity } from "./entities";
import { billPayment, itemSaleBill } from "./sales";

// loan: cash the shop gave. One running account per entity.
export const loan = pgTable("loan", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  borrower: uuid("borrower").notNull().unique().references(() => entity.id),
  // A day to chase this account. From that day, while anything is still owed, it is flagged in
  // the sidebar, on the dashboard and on the Loans page.
  remindOn: date("remind_on", { mode: "string" }),
});

export const loanEntry = pgTable("loan_entry", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  loan: uuid("loan").notNull().references(() => loan.id),
  date: timestamp("date", { mode: "string" }),
  type: text("type"), // given, repayment
  amt: rupees("amt"),
  // cash, online, opening; no cash moves for purchase_excess (a supplier was paid beyond a
  // corrected purchase bill) and purchase (that money used on one of their bills, a repayment)
  mode: text("mode"),
  note: text("note"), // what the money was for, e.g. "Ram wedding" or "tops 1.31 g"
  billPayment: uuid("bill_payment").references(() => billPayment.id), // for purchase_excess and purchase
  returnBill: uuid("return_bill").references(() => itemSaleBill.id), // for mode return: the sale bill whose returned piece paid this
});

// lend: cash the shop took. One running account per entity. A customer's deposit (money left
// with the shop, not against an order) is kept here too, and a sale bill can be paid out of it.
export const lend = pgTable("lend", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  lender: uuid("lender").notNull().unique().references(() => entity.id),
  remindOn: date("remind_on", { mode: "string" }), // as on loan: a day to settle this account
});

export const lendEntry = pgTable("lend_entry", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  lend: uuid("lend").notNull().references(() => lend.id),
  date: timestamp("date", { mode: "string" }),
  type: text("type"), // taken, repayment
  amt: rupees("amt"),
  // cash, online; opening for what was owed before the app was used. No cash moves for sale (the
  // money held paid part of a sale bill, a repayment) and sale_cancel (that bill was cancelled
  // and the money is held again, taken).
  mode: text("mode"),
  sale: uuid("sale").references(() => itemSaleBill.id), // the bill, for modes sale and sale_cancel
  note: text("note"), // what the money is for, e.g. "to be used with BC no. 14"
});

// BC: a customer pays the same instalment every month for a term. Once the term has run, the shop
// fixes what the BC is worth (what was paid, plus the bonus if the shop allows it) and the customer
// spends that on sale bills; what is left after a bill stays on the BC. It cannot be used before.
export const bc = pgTable("bc", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  customer: uuid("customer").notNull().references(() => entity.id),
  cardNo: text("card_no"), // the number on the customer's card or in the BC book
  startDate: date("start_date", { mode: "string" }).notNull(), // the first instalment falls due on it
  instalment: rupees("instalment").notNull(),
  months: integer("months").notNull(),
  multiplier: pct("multiplier").notNull(), // a fully paid BC is worth this many instalments: 13.5 for 12 months
  // Set when the BC is matured. bonus is 0 when the shop did not allow it; value is paid + bonus.
  maturedAt: timestamp("matured_at", { mode: "string" }),
  bonus: rupees("bonus"),
  value: rupees("value"),
  note: text("note"),
});

export const bcPayment = pgTable("bc_payment", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  bc: uuid("bc").notNull().references(() => bc.id),
  date: timestamp("date", { mode: "string" }),
  amt: rupees("amt"),
  mode: text("mode"), // cash, online; opening for what was paid before the app was used
});

// Per-entity dues, one column per source. The first five are owed to the shop,
// the last three are owed by the shop. Gold loan interest is not included.
export const entityBalance = pgView("entity_balance", {
  entity: uuid("entity"),
  name: text("name"),
  type: text("type"),
  saleDue: rupees("sale_due"),
  repairDue: rupees("repair_due"),
  loanDue: rupees("loan_due"),
  goldLoanPrincipalDue: rupees("gold_loan_principal_due"),
  supplierReturnDue: rupees("supplier_return_due"),
  billDue: rupees("bill_due"),
  lendDue: rupees("lend_due"),
  oldItemDue: rupees("old_item_due"),
}).as(sql`
  select
    e.id as entity,
    e.name,
    e.type,
    coalesce((select sum(coalesce(s.total_amt, 0) - coalesce(s.paid_amt, 0)) from item_sale_bill s where s.customer = e.id and s.cancelled_at is null), 0) as sale_due,
    coalesce((select sum(coalesce(r.amt, 0) - coalesce(r.paid_amt, 0)) from item_repairing r where r.customer = e.id), 0) as repair_due,
    coalesce((select sum(case when le.type = 'repayment' then -le.amt else le.amt end) from loan l join loan_entry le on le.loan = l.id where l.borrower = e.id), 0) as loan_due,
    coalesce((select sum(coalesce(g.amt, 0) - coalesce(g.amt_paid, 0)) from gold_loan g where g.customer = e.id and g.status = 'active'), 0) as gold_loan_principal_due,
    coalesce((select sum(coalesce(sr.amt, 0)) from supplier_return sr where sr.supplier = e.id), 0)
      - coalesce((select sum(coalesce(st.amt, 0)) from supplier_return sr join supplier_return_settlement st on st.supplier_return = sr.id where sr.supplier = e.id), 0) as supplier_return_due,
    coalesce((select sum(coalesce(b.bill_amt, 0) - coalesce(b.paid_amt, 0)) from bill b where b.supplier = e.id), 0) as bill_due,
    coalesce((select sum(case when le.type = 'repayment' then -le.amt else le.amt end) from lend l join lend_entry le on le.lend = l.id where l.lender = e.id), 0) as lend_due,
    coalesce((select sum(coalesce(o.amt, 0) - coalesce(o.paid_amt, 0)) from old_item o where o.customer = e.id and o.sale_bill is null and o."order" is null and o.gold_loan is null), 0) as old_item_due
  from entity e
`);
