import {
  auditTimestamps,
  boolean,
  check,
  date,
  grams,
  integer,
  pct,
  pgTable,
  qty,
  rupees,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "./shared";
import { sql } from "drizzle-orm";

import { entity, miscItem, users } from "./entities";
import { bc } from "./finance";

export const bill = pgTable("bill", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  supplier: uuid("supplier").references(() => entity.id),
  date: timestamp("date", { mode: "string" }),
  metal: text("metal"), // Gold or Silver, never mixed on one bill
  standard: text("standard"), // 995, 999, 100
  // Per gram of fine. Empty while the rate is not fixed yet: the bill then owes its fine in grams,
  // and its making and extra charges in rupees, until a cash payment beyond those fixes the rate.
  rate: rupees("rate"),
  // A bill owes two things: fine, in grams (see fine_pure), and labour (making and extra charges),
  // in rupees. bill_amt and paid_amt are both kept in rupees from them by refreshBill (lib/purchase-bill):
  //   bill_amt = labour + adjustment + fine × price      paid_amt = cash paid + fine_paid × price
  // where price is a gram of fine in rupees: rate × 100 ÷ standard, or the rate for an older bill.
  // so that what is due is bill_amt − paid_amt; with no rate, both leave the fine out.
  billAmt: rupees("bill_amt"),
  fine: grams("fine"),
  labour: rupees("labour"),
  // Rupees put on or taken off the whole bill: minus for a round-off or discount the supplier
  // allows, plus for a charge. Counted with the labour, so rupees pay it first like the labour.
  adjustment: rupees("adjustment"),
  finePaid: grams("fine_paid"), // fine and langdi given against the bill, counted as its fine is
  paidAmt: rupees("paid_amt"),
  // How the bill's fine is counted. False (bills saved before 2026-12-03): fine = weight ×
  // (melting + wastage) ÷ standard, in grams of the standard, priced at the rate. True: fine =
  // weight × (melting + wastage) ÷ 100, in grams of pure metal, whatever the standard; the
  // standard is the bar the rate is for, so a gram of fine costs rate × 100 ÷ standard. fine,
  // fine_paid and every payment's fine_credit are then in pure grams. A bill turns true when edited.
  finePure: boolean("fine_pure").notNull().default(false),
  // Grams put on or taken off the fine worked out from the items, so that the bill matches the
  // supplier's paper bill to the milligram. Already counted in fine.
  fineAdjustment: grams("fine_adjustment"),
  // Rupees of labour on the whole bill (not on any one item), added after GST and carrying none.
  billLabour: rupees("bill_labour"),
  // GST charged by the supplier, in percent of the items' amount (fine at its price, with the
  // items' making and extra charges); empty for a bill without GST. Owed in rupees, with the labour.
  gstPct: pct("gst_pct"),
  dueDate: date("due_date", { mode: "string" }), // the day the supplier's credit runs out; empty when none was agreed
  // Taken off this bill for pieces sent back earlier (supplier_return_use): grams of fine, and
  // rupees of their making and extra charges. fine and labour above are what is left after them.
  returnFine: grams("return_fine"),
  returnLabour: rupees("return_labour"),
});

export const itemType =pgTable("item_type", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull(),
  metal: text("metal"), // Gold, Silver
  desc: text("desc"),
  nextLabel: integer("next_label").default(1).notNull(),
  // Sold loose by weight (mani), not as labelled pieces: its stock is in loose_stock_ledger.
  loose: boolean("loose").default(false).notNull(),
  piecesPerGram: integer("pieces_per_gram"), // 6 for 1x6; only used to show an approximate count
  // A loose type kept by piece count as well as weight (phuli, nath), not by weight alone (mani).
  counted: boolean("counted").default(false).notNull(),
});

export const billPayment = pgTable("bill_payment", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  date: timestamp("date", { mode: "string" }),
  bill: uuid("bill").references(() => bill.id),
  // Rupees paid, for cash, online, return_credit, loan (out of the supplier's loan account) and
  // to_loan (negative: paid beyond the corrected bill, moved to that account). Empty for metal.
  amt: rupees("amt"),
  // cash, online, return_credit, loan, to_loan; fine, langdi, fine_balance (out of the fine the
  // supplier holds of ours), fine_to_balance (negative: fine beyond the corrected bill, moved there)
  mode: text("mode"),
  fineWeight: grams("fine_weight"), // the metal handed over, in its own standard
  standard: text("standard"), // standard of the metal given
  // For metal modes: the grams this takes off the fine owed, counted as the bill counts its fine
  // (pure for a fine_pure bill, else its standard). Set
  // exactly when the row is a metal one; cash rows leave it empty.
  fineCredit: grams("fine_credit"),
});

// Fine the shop has given a supplier beyond what a bill owed (a piece of bullion cannot be cut
// to the milligram), or that came off a bill when it was corrected: the supplier holds it for the
// shop. One bucket per metal and standard; what is held is the "owed" lines less the "settled" ones.
export const supplierFineEntry = pgTable("supplier_fine_entry", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  date: timestamp("date", { mode: "string" }),
  supplier: uuid("supplier").notNull().references(() => entity.id),
  metal: text("metal").notNull(),
  standard: text("standard").notNull(),
  type: text("type").notNull(), // owed (the supplier holds more), settled (less)
  weight: grams("weight").notNull(), // in the standard above
  // excess (given beyond a bill), edit (a corrected bill owed less), bill (used on a bill),
  // returned (the supplier handed it back)
  mode: text("mode").notNull(),
  billPayment: uuid("bill_payment").references(() => billPayment.id),
  note: text("note"),
});

export const itemOrder = pgTable("item_order", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  customer: uuid("customer").references(() => entity.id),
  date: timestamp("date", { mode: "string" }),
  name: text("name"),
  metal: text("metal"),
  weight: grams("weight"),
  melting: pct("melting"),
  status: text("status"),
  rateBooked: boolean("rate_booked").default(false).notNull(),
  bookedRate: rupees("booked_rate"),
  amt: rupees("amt"),
  amtPaid: rupees("amt_paid"),
});

export const itemOrderPayment = pgTable("item_order_payment", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  order: uuid("order").notNull().references(() => itemOrder.id),
  date: timestamp("date", { mode: "string" }),
  amt: rupees("amt"),
  mode: text("mode"),
});

// One physical piece as the supplier billed it. It becomes a piece in the shop (item_stock) only when
// it is labelled; the weights there are the shop's own and may differ from the bill's.
export const itemPurchased = pgTable("item_purchased", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  bill: uuid("bill").references(() => bill.id),
  itemType: uuid("item_type").references(() => itemType.id),
  grossWeight: grams("gross_weight"),
  netWeight: grams("net_weight"),
  melting: pct("melting"),
  wastage: pct("wastage"),
  making: rupees("making"), // per gram of net weight
  extraCharges: rupees("extra_charges"),
  amt: rupees("amt"),
  order: uuid("order").references(() => itemOrder.id),
});

export const goldLoan = pgTable("gold_loan", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  customer: uuid("customer").references(() => entity.id),
  item: text("item"),
  desc: text("desc"),
  weight: grams("weight"),
  date: timestamp("date", { mode: "string" }),
  amt: rupees("amt"),
  amtPaid: rupees("amt_paid"), // principal only
  interest: pct("interest"), // percent per month, simple
  status: text("status").default("active"), // active, closed, defaulted
});

export const goldLoanPayment = pgTable("gold_loan_payment", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  loan: uuid("loan").references(() => goldLoan.id),
  date: timestamp("date", { mode: "string" }),
  amt: rupees("amt"),
  type: text("type"),
  mode: text("mode"),
  desc: text("desc"),
});

// Langdi (melted old metal) is tracked by weight; pieces is only a soft count.
// fine = (weight - refining_deduction) × (tested_purity - purity_cut) ÷ standard received.
export const langdiLedger = pgTable("langdi_ledger", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  date: timestamp("date", { mode: "string" }),
  metal: text("metal"),
  direction: text("direction"),
  weight: grams("weight"),
  pieces: integer("pieces"),
  estPurity: pct("est_purity"),
  testedPurity: pct("tested_purity"),
  // Purity points taken off the tested figure as agreed for this trade (76.2 tested, 0.1 cut → 76.1).
  purityCut: pct("purity_cut"),
  refiningDeduction: grams("refining_deduction"),
  fineWeight: grams("fine_weight"),
  standard: text("standard"),
  sourceTable: text("source_table"), // melt, fine_trade, bill_payment, cash_sale
  sourceId: uuid("source_id"),
  // Filled when langdi is sold for cash.
  entity: uuid("entity").references(() => entity.id),
  amt: rupees("amt"),
  mode: text("mode"),
  desc: text("desc"),
});

export const oldItem = pgTable("old_item", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  customer: uuid("customer").references(() => entity.id),
  date: timestamp("date", { mode: "string" }),
  weight: grams("weight"),
  metal: text("metal"), // Gold, Silver, Phuli
  amt: rupees("amt"),
  paidAmt: rupees("paid_amt"),
  melting: pct("melting"),
  saleBill: uuid("sale_bill").references(() => itemSaleBill.id),
  order: uuid("order").references(() => itemOrder.id),
  goldLoan: uuid("gold_loan").references(() => goldLoan.id), // defaulted pledge
  status: text("status"), // vault, melted, refurbished, returned (its sale bill was cancelled)
  processedDate: timestamp("processed_date", { mode: "string" }),
  langdiEntry: uuid("langdi_entry").references(() => langdiLedger.id),
});

// Old metal is kept as one weight per metal. Each melt and each weighing writes what left it.
export const oldMetalOut = pgTable("old_metal_out", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  date: timestamp("date", { mode: "string" }).notNull(),
  metal: text("metal").notNull(), // Gold, Silver, Phuli
  book: grams("book").notNull(), // on the books just before
  melted: grams("melted").notNull(), // 0 for a weighing
  short: grams("short").notNull(), // lost from the books without melting; negative when the scale showed more
  langdiEntry: uuid("langdi_entry").references(() => langdiLedger.id),
  reason: text("reason"), // of a weighing: "cleaning" when stones or meenakari were taken off
  createdBy: integer("created_by").references(() => users.id),
});

export const oldItemPayment = pgTable("old_item_payment", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  oldItem: uuid("old_item").notNull().references(() => oldItem.id),
  date: timestamp("date", { mode: "string" }),
  amt: rupees("amt"),
  mode: text("mode"),
});

export const itemStock = pgTable(
  "item_stock",
  {
    ...auditTimestamps(),
    id: uuid("id").defaultRandom().primaryKey(),
    date: timestamp("date", { mode: "string" }),
    itemType: uuid("item_type").references(() => itemType.id),
    metal: text("metal"),
    grossWeight: grams("gross_weight"),
    netWeight: grams("net_weight"),
    melting: pct("melting"),
    huid: text("huid").unique(),
    label: integer("label"),
    item: uuid("item").references(() => itemPurchased.id),
    status: text("status"), // stock, on_approval, sold, returned_to_supplier, melted
    oldItemSource: uuid("old_item_source").references(() => oldItem.id),
    langdiEntry: uuid("langdi_entry").references(() => langdiLedger.id),
  },
  (table) => ({
    typeLabelUnique: uniqueIndex("item_stock_type_label_uq").on(table.itemType, table.label),
    // A purchased item is labelled only once.
    itemUnique: uniqueIndex("item_stock_item_uq").on(table.item),
    sourceCheck: check(
      "item_stock_source_check",
      sql`(${table.item} is not null and ${table.oldItemSource} is null) or (${table.item} is null and ${table.oldItemSource} is not null)`,
    ),
  }),
);

// Loose metal (mani) is tracked by weight, per item type and melting. What is on hand is the ins
// minus the outs; no balance is stored.
export const looseStockLedger = pgTable(
  "loose_stock_ledger",
  {
    ...auditTimestamps(),
    id: uuid("id").defaultRandom().primaryKey(),
    date: timestamp("date", { mode: "string" }),
    itemType: uuid("item_type").notNull().references(() => itemType.id),
    melting: pct("melting"),
    // The lot's purchase terms. A lot is kept apart by type, melting, wastage and making, since two
    // lots at one melting can have cost differently. Extra charges stay on the purchase bill.
    wastage: pct("wastage").notNull().default(0), // supplier's wastage, percent
    making: rupees("making").notNull().default(0), // supplier's making, rupees per gram
    direction: text("direction"), // in, out
    pieces: integer("pieces"), // pieces moved, for a type counted in pieces; null otherwise
    weight: grams("weight"),
    sourceTable: text("source_table"), // item_purchased, item_sale, sale_cancel, stock_check
    sourceId: uuid("source_id"),
    desc: text("desc"),
  },
  (table) => ({
    // A purchased item is added to loose stock only once.
    purchasedUnique: uniqueIndex("loose_stock_purchased_uq").on(table.sourceId).where(sql`${table.sourceTable} = 'item_purchased'`),
  }),
);

export const itemApproval = pgTable("item_approval", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  item: uuid("item").notNull().references(() => itemStock.id),
  entity: uuid("entity").notNull().references(() => entity.id),
  dateOut: timestamp("date_out", { mode: "string" }),
  dateBack: timestamp("date_back", { mode: "string" }),
  outcome: text("outcome"), // returned, sold
  note: text("note"),
});

// A piece sent back to its supplier. The original bill is only referenced, never changed. The
// supplier then owes the shop its fine (pure grams: weight × (melting + wastage) ÷ 100), and its
// making and extra charges if they agreed to give those back; both come off a later bill
// (supplier_return_use). Returns recorded before this have no net_weight: they were valued in
// rupees (amt) and are settled through supplier_return_settlement.
export const supplierReturn = pgTable("supplier_return", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  date: timestamp("date", { mode: "string" }),
  supplier: uuid("supplier").notNull().references(() => entity.id),
  item: uuid("item").notNull().references(() => itemStock.id),
  bill: uuid("bill").references(() => bill.id),
  amt: rupees("amt"),
  fine: grams("fine"),
  netWeight: grams("net_weight"), // the weight the supplier accepted back
  melting: pct("melting"),
  wastage: pct("wastage"),
  labour: rupees("labour"), // making × weight + extra charges, as the supplier billed them
  labourBack: boolean("labour_back").notNull().default(false), // the supplier gives the labour back
});

// What of a return has been settled: taken off a bill (bill is set), or settled directly with the
// supplier, who handed back fine metal (mode metal) or paid for it (cash, online). A bill smaller
// than the return takes part of it.
export const supplierReturnUse = pgTable("supplier_return_use", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  supplierReturn: uuid("supplier_return").notNull().references(() => supplierReturn.id),
  bill: uuid("bill").references(() => bill.id),
  fine: grams("fine").notNull(), // pure grams this clears
  labour: rupees("labour").notNull(), // rupees of making and extra this clears
  // The rest is for a direct settlement only.
  date: timestamp("date", { mode: "string" }),
  mode: text("mode"), // metal, cash, online
  amt: rupees("amt"), // money received, for the fine and the labour together
  metalWeight: grams("metal_weight"), // metal handed back, in the standard below
  standard: text("standard"),
});

export const supplierReturnSettlement = pgTable("supplier_return_settlement", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  supplierReturn: uuid("supplier_return").notNull().references(() => supplierReturn.id),
  date: timestamp("date", { mode: "string" }),
  mode: text("mode"), // cash, online, fine, bill_credit
  amt: rupees("amt"),
  fineWeight: grams("fine_weight"),
  standard: text("standard"),
  billPayment: uuid("bill_payment").references(() => billPayment.id), // the return_credit row, for bill_credit
});

export const itemSaleBill = pgTable("item_sale_bill", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  date: timestamp("date", { mode: "string" }),
  customer: uuid("customer").references(() => entity.id),
  order: uuid("order").references(() => itemOrder.id),
  computedAmt: rupees("computed_amt"),
  discount: rupees("discount"),
  totalAmt: rupees("total_amt"),
  paidAmt: rupees("paid_amt"),
  // GST charged on the bill's metal lines, in percent (GST_PCT); empty for a bill without GST,
  // whose lines carry gst 0. Misc items never carry GST.
  gstPct: pct("gst_pct"),
  // Set when the bill is cancelled. The bill and its payments are kept; the money is reversed
  // by new cash ledger entries on the day of cancellation.
  cancelledAt: timestamp("cancelled_at", { mode: "string" }),
  cancelReason: text("cancel_reason"),
  // The printed bill's number: a Tax Invoice (bill with GST) and an estimate (without) each have
  // their own series, starting again at 1 each financial year (April to March), e.g. 2026-27/12.
  billSeries: text("bill_series"), // tax, estimate
  finYear: text("fin_year"), // 2026-27
  billNo: integer("bill_no"),
  // The number printed on the bill book's page, when the bill was written onto one. It then stands
  // as the bill's number.
  bookNo: text("book_no"),
}, (table) => ({
  billNoUnique: uniqueIndex("item_sale_bill_no_uq").on(table.billSeries, table.finYear, table.billNo),
}));

// The last number given in each bill series and financial year; the next bill takes last + 1.
export const billCounter = pgTable("bill_counter", {
  series: text("series").notNull(),
  finYear: text("fin_year").notNull(),
  last: integer("last").notNull(),
}, (table) => ({
  seriesYearUnique: uniqueIndex("bill_counter_series_year_uq").on(table.series, table.finYear),
}));

export const itemSale =pgTable("item_sale", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  item: uuid("item").references(() => itemStock.id),
  // A loose line has no stock piece; it carries the type, melting and weight sold instead.
  itemType: uuid("item_type").references(() => itemType.id),
  weight: grams("weight"),
  melting: pct("melting"),
  // A loose line's lot (its wastage and making) and the pieces sold, so a cancelled bill puts them
  // back into the same lot.
  lotWastage: pct("lot_wastage"),
  lotMaking: rupees("lot_making"),
  pieces: integer("pieces"),
  // A labelled piece weighed at the sale at other than its tag (the scale, or a lock or hook
  // changed for the customer): the weight billed. Empty when it is the tag's weight. The
  // difference is not recorded anywhere else.
  soldWeight: grams("sold_weight"),
  // The tag's weight when the piece was sold, written only when the piece's weight in stock is
  // changed afterwards (itemWeightChange), so that this bill goes on showing what it was made on.
  tagWeight: grams("tag_weight"),
  // The label the piece was sold under, written only when it is given another afterwards
  // (itemLabelChange), so that this bill goes on showing it.
  soldLabel: integer("sold_label"),
  bill: uuid("bill").references(() => itemSaleBill.id),
  rate: rupees("rate"), // purity rate used: daily rate × melting ÷ 100
  makingPct: pct("making_pct"), // wastage included
  metalValue: rupees("metal_value"),
  makingAmt: rupees("making_amt"),
  gst: rupees("gst"),
  amt: rupees("amt"),
});

// A misc item (a stone, say) sold on a sale bill alongside its metal: quantity × unit price, no GST.
// It comes out of the misc item's stock while the bill stands.
export const itemSaleMisc = pgTable("item_sale_misc", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  bill: uuid("bill").notNull().references(() => itemSaleBill.id),
  item: uuid("item").notNull().references(() => miscItem.id),
  qty: qty("qty").notNull(),
  unitPrice: rupees("unit_price").notNull(),
  amt: rupees("amt").notNull(),
});

export const itemSaleDetails = pgTable("item_sale_details", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  sale: uuid("sale").references(() => itemSaleBill.id),
  date: timestamp("date", { mode: "string" }),
  amtPaid: rupees("amt_paid"),
  mode: text("mode"), // cash, online, old_item, order_advance, bc, lend (money the shop held for the customer), return
  bc: uuid("bc").references(() => bc.id), // the BC spent, for mode bc
  // For mode return: the bill that took the piece back, whose credit paid this. It is this bill
  // itself, or an earlier bill of the customer's that the credit paid off.
  returnBill: uuid("return_bill").references(() => itemSaleBill.id),
});

// A line of an earlier sale bill that the customer brought back, set against a new bill
// (against_bill). The earlier bill is not changed: its line is only marked returned by this row.
// The piece goes back into stock, a loose line into its lot. amt is the credit given (at most what
// was paid for the line) and gst the part of it that is GST reversed, for the credit note.
export const saleReturn = pgTable("sale_return", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  date: timestamp("date", { mode: "string" }),
  line: uuid("line").notNull().unique().references(() => itemSale.id),
  fromBill: uuid("from_bill").notNull().references(() => itemSaleBill.id),
  againstBill: uuid("against_bill").notNull().references(() => itemSaleBill.id),
  customer: uuid("customer").references(() => entity.id),
  amt: rupees("amt").notNull(),
  gst: rupees("gst").notNull(),
});

// A stock piece's weight changed: weighed again as a customer brought it back (against_bill, the
// bill that took it back), as when a payal comes without its kadi and a spare one is put on, or
// corrected by the owner. The difference is only a loss or gain; it is not recorded anywhere else.
export const itemWeightChange = pgTable("item_weight_change", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  date: timestamp("date", { mode: "string" }).notNull(),
  item: uuid("item").notNull().references(() => itemStock.id),
  againstBill: uuid("against_bill").references(() => itemSaleBill.id),
  oldGross: grams("old_gross"),
  oldNet: grams("old_net"),
  newGross: grams("new_gross").notNull(),
  newNet: grams("new_net").notNull(),
  reason: text("reason"),
});

// A piece a customer brought back (on against_bill) went into stock under a new label.
export const itemLabelChange = pgTable("item_label_change", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  date: timestamp("date", { mode: "string" }).notNull(),
  item: uuid("item").notNull().references(() => itemStock.id),
  againstBill: uuid("against_bill").notNull().references(() => itemSaleBill.id),
  oldLabel: integer("old_label").notNull(),
  newLabel: integer("new_label").notNull(),
});

export const itemRepairing = pgTable("item_repairing", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  customer: uuid("customer").references(() => entity.id),
  desc: text("desc"),
  receivedDate: timestamp("received_date", { mode: "string" }),
  receivedWeight: grams("received_weight"),
  status: text("status"), // taken, sent for repair, repaired, returned
  karigar: uuid("karigar").references(() => entity.id),
  // Set when the piece repaired is the shop's own, from stock; there is no customer then.
  item: uuid("item").references(() => itemStock.id),
  sentDate: timestamp("sent_date", { mode: "string" }),
  doneDate: timestamp("done_date", { mode: "string" }),
  returnedDate: timestamp("returned_date", { mode: "string" }),
  returnedWeight: grams("returned_weight"),
  amt: rupees("amt"),
  paidAmt: rupees("paid_amt"),
});

export const itemRepairingPayment = pgTable("item_repairing_payment", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  repair: uuid("repair").notNull().references(() => itemRepairing.id),
  date: timestamp("date", { mode: "string" }),
  amt: rupees("amt"),
  mode: text("mode"),
  returnBill: uuid("return_bill").references(() => itemSaleBill.id), // for mode return: as on item_sale_details
});

// The running account with a karigar: metal in grams and labour in rupees, settled later. `fine`
// (in `standard`) and `labour` are signed: plus is what the shop owes more, minus what it gave.
export const karigarEntry = pgTable("karigar_entry", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  date: timestamp("date", { mode: "string" }).notNull(),
  karigar: uuid("karigar").notNull().references(() => entity.id),
  repair: uuid("repair").references(() => itemRepairing.id),
  type: text("type").notNull(), // job, fine, langdi, metal_cash, labour_cash, opening
  metal: text("metal"),
  weight: grams("weight"), // job: metal used; otherwise the metal given
  melting: pct("melting"), // job: agreed melting
  wastage: pct("wastage"), // job
  standard: text("standard"), // 995, 999, 100
  fine: grams("fine").notNull().default(0),
  labour: rupees("labour").notNull().default(0),
  making: rupees("making"), // job: per gram
  extra: rupees("extra"), // job
  rate: rupees("rate"), // metal_cash: per gram of `standard`
  amt: rupees("amt"), // cash paid
  mode: text("mode"), // cash, online
  note: text("note"),
});

export const fineTrade = pgTable("fine_trade", {
  ...auditTimestamps(),
  id: uuid("id").defaultRandom().primaryKey(),
  date: timestamp("date", { mode: "string" }),
  type: text("type"), // purchase, sale
  entity: uuid("entity").references(() => entity.id),
  metal: text("metal"),
  standard: text("standard"),
  weight: grams("weight"),
  rate: rupees("rate"),
  amt: rupees("amt"),
  mode: text("mode"), // cash, online, langdi
});
