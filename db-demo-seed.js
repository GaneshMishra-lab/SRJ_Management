// Fills the demo database (the Neon branch "demo", made from production) with made-up books, for the public demo site:
// a second Vercel project on this repo with DEMO_MODE=1 that only reads.
//   node --env-file=.env.local db-demo-seed.js            dry run: says what it would do, changes nothing
//   node --env-file=.env.local db-demo-seed.js --apply    wipe the demo branch and fill it again
//
// It only ever connects to DATABASE_URL_DEMO, and refuses to run when that is the production or the
// test database. DATABASE_URL is left alone, so the app and the other scripts stay where they are.
//
// 1. Every table is emptied except the day book's heads, rules and settings, which the demo shares.
// 2. A demo owner login is made (DEMO_USERNAME / DEMO_PASSWORD, or demo / demo1234).
// 3. An opening position of invented customers, stock, girvi, BC, udhari and so on is written to
//    opening/demo-data.xlsx and loaded with db-opening-import.js, as the real books were.
// 4. The three weeks since are filled in the way the app's own forms write them: daily rates, sale
//    bills, BC instalments, girvi interest, a new girvi, udhari repaid and the day's expenses.
// 5. A Postgres login that can only read is made, and its connection string is saved in .env.local
//    as DATABASE_URL_DEMO_READONLY. That one goes into the demo Vercel project, never the owner's.
// Every name, number and figure here is made up. The same run always makes the same books, with
// dates counted back from the day it is run.
import ExcelJS from 'exceljs';
import { Pool } from '@neondatabase/serverless';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import bcrypt from 'bcryptjs';
import { SHEETS } from './db-opening-sheets.js';

const apply = process.argv.includes('--apply');
const ENV_FILE = '.env.local';
const WORKBOOK = 'opening/demo-data.xlsx';
const KEEP = new Set(['daybook_head', 'daybook_rule', 'daybook_settings']);
const READER = 'demo_reader';
const username = (process.env.DEMO_USERNAME ?? 'demo').trim().toLowerCase();
const password = process.env.DEMO_PASSWORD ?? 'demo1234';

const url = process.env.DATABASE_URL_DEMO;
const hostOf = (value) => { try { return new URL(value).host; } catch { return null; } };
if (!url) {
  console.error(`${ENV_FILE} has no DATABASE_URL_DEMO. Make an empty Neon branch named "demo" and add its connection string.`);
  process.exit(1);
}
for (const other of ['DATABASE_URL_PROD', 'DATABASE_URL_TEST']) {
  if (process.env[other] && hostOf(process.env[other]) === hostOf(url)) {
    console.error(`DATABASE_URL_DEMO points at the same database as ${other}. The demo needs a branch of its own.`);
    process.exit(1);
  }
}

// ---- Made-up numbers that come out the same every run ----

let seed = 20261101;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const between = (low, high) => low + random() * (high - low);
const whole = (low, high) => Math.floor(between(low, high + 1));
const pick = (list) => list[Math.floor(random() * list.length)];
const chance = (p) => random() < p;
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const round3 = (n) => Math.round((n + Number.EPSILON) * 1000) / 1000;

// ---- The shop's calendar ----

const istDay = (date) => new Date(date.getTime() + 330 * 60 * 1000).toISOString().slice(0, 10);
const addDays = (day, n) => new Date(new Date(`${day}T00:00:00Z`).getTime() + n * 86400000).toISOString().slice(0, 10);
const dmy = (day) => `${day.slice(8, 10)}/${day.slice(5, 7)}/${day.slice(0, 4)}`;
// A moment on the shop's clock, stored the way the app stores it: UTC, without a zone.
const at = (day, hour, minute = 0) => new Date(`${day}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+05:30`).toISOString();
const shopHours = (day) => at(day, whole(10, 19), whole(0, 59));

const today = istDay(new Date());
const cutover = addDays(today, -21);
const monthsBack = (n) => { const d = new Date(`${cutover}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - n); return d.toISOString().slice(0, 10); };
const daysBack = (n) => addDays(cutover, -n);

// ---- People ----

const CUSTOMERS = [
  'Sunita Patil', 'Ramesh Jadhav', 'Kavita Deshmukh', 'Anil Pawar', 'Meena Kulkarni', 'Suresh Gaikwad',
  'Pooja Shinde', 'Vijay More', 'Lata Chavan', 'Prakash Bhosale', 'Asha Salunkhe', 'Ganesh Kale',
  'Rekha Wagh', 'Santosh Mane', 'Nirmala Joshi', 'Dinesh Thakur', 'Shobha Kadam', 'Mahesh Raut',
  'Usha Sawant', 'Rajesh Yadav', 'Vandana Pande', 'Sachin Bhagat', 'Jyoti Nikam', 'Arun Mhatre',
  'Savita Kamble', 'Nitin Lokhande', 'Archana Sonawane', 'Kishor Dhumal',
];
const SUPPLIERS = ['Mahalaxmi Bullion', 'Om Sai Chains', 'Shree Ganesh Karigar', 'Navkar Silver Works'];

// ---- What the opening workbook holds ----

const GOLD_TYPES = [
  { name: 'Ring', count: 22, weight: [2, 6], melting: [76, 91.6] },
  { name: 'Chain', count: 14, weight: [6, 22], melting: [84, 91.6] },
  { name: 'Tops', count: 18, weight: [1.8, 5], melting: [76, 91.6] },
  { name: 'Pendant', count: 12, weight: [1.5, 5], melting: [76] },
  { name: 'Bangle', count: 6, weight: [10, 24], melting: [91.6] },
  { name: 'Mangalsutra', count: 8, weight: [6, 18], melting: [91.6] },
];
const SILVER_TYPES = [
  { name: 'Payal', count: 40, weight: [25, 90], melting: [70, 92.5] },
  { name: 'Ring', count: 30, weight: [3, 9], melting: [92.5] },
  { name: 'Bracelet', count: 16, weight: [12, 40], melting: [70, 92.5] },
  { name: 'Jodvi', count: 24, weight: [4, 12], melting: [70] },
  { name: 'Glass', count: 8, weight: [60, 140], melting: [92.5] },
  { name: 'Coin 10 g', count: 20, weight: [10, 10], melting: [99.9] },
];

function stockRows() {
  const rows = [];
  const huids = new Set();
  const huid = () => {
    const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code;
    do code = Array.from({ length: 6 }, () => pick([...letters])).join(''); while (huids.has(code));
    huids.add(code);
    return code;
  };
  for (const [metal, types] of [['Gold', GOLD_TYPES], ['Silver', SILVER_TYPES]]) {
    for (const type of types) {
      // Labels with gaps, as a shop's are once pieces have been sold.
      let label = whole(1, 6);
      for (let n = 0; n < type.count; n++) {
        const net = round3(between(...type.weight));
        const stoneWeight = metal === 'Gold' && type.name === 'Pendant' && chance(0.5) ? round3(between(0.1, 0.6)) : 0;
        rows.push({
          'Item type': type.name, Metal: metal, Label: label,
          'Gross weight': round3(net + stoneWeight), 'Net weight': net,
          Melting: pick(type.melting), Wastage: metal === 'Gold' ? 4 : 0,
          Making: metal === 'Gold' ? 0 : pick([0, 0, 15]),
          HUID: metal === 'Gold' ? huid() : null,
          Date: dmy(daysBack(whole(5, 300))),
          'On approval with': null,
        });
        label += whole(1, 3);
      }
    }
  }
  rows[3]['On approval with'] = 'Kavita Deshmukh';
  rows[30]['On approval with'] = 'Prakash Bhosale';
  return rows;
}

// A BC's instalments fall due on its start day each month; those before the cutover are paid.
const bcPlan = [
  { 'Card no': '21', party: 'Sunita Patil', start: monthsBack(11), instalment: 1000 },
  { 'Card no': '22', party: 'Pooja Shinde', start: monthsBack(8), instalment: 2000 },
  { 'Card no': '23', party: 'Lata Chavan', start: monthsBack(6), instalment: 500 },
  { 'Card no': '24', party: 'Rekha Wagh', start: monthsBack(4), instalment: 1000 },
  { 'Card no': '25', party: 'Jyoti Nikam', start: monthsBack(2), instalment: 3000 },
  { 'Card no': '26', party: 'Usha Sawant', start: addDays(monthsBack(1), -5), instalment: 1000 },
];
const dueDates = (start, months) => Array.from({ length: months }, (_, n) => {
  const d = new Date(`${start}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 10);
});

const girviPlan = [
  { ref: '101', party: 'Ramesh Jadhav', item: 'Gold chain', weight: 12.4, back: 210, amt: 60000, interest: 2 },
  { ref: '102', party: 'Anil Pawar', item: 'Pair of gold bangles', weight: 21.8, back: 180, amt: 110000, interest: 1.5 },
  { ref: '103', party: 'Suresh Gaikwad', item: 'Mangalsutra', weight: 9.6, back: 150, amt: 45000, interest: 2 },
  { ref: '104', party: 'Vijay More', item: 'Gold ring and tops', weight: 6.2, back: 120, amt: 28000, interest: 2.5 },
  { ref: '105', party: 'Santosh Mane', item: 'Silver payal, 2 pairs', weight: 182, back: 95, amt: 12000, interest: 3 },
  { ref: '106', party: 'Dinesh Thakur', item: 'Gold chain with pendant', weight: 15.1, back: 80, amt: 72000, interest: 2 },
  { ref: '107', party: 'Mahesh Raut', item: 'Gold coin 10 g', weight: 10, back: 60, amt: 55000, interest: 1.5 },
  { ref: '108', party: 'Rajesh Yadav', item: 'Gold bracelet', weight: 11.3, back: 45, amt: 50000, interest: 2 },
  { ref: '109', party: 'Sachin Bhagat', item: 'Silver glass set', weight: 410, back: 30, amt: 25000, interest: 2.5 },
  { ref: '110', party: 'Nitin Lokhande', item: 'Gold tops', weight: 4.8, back: 12, amt: 20000, interest: 2 },
];

function workbookRows() {
  const bcs = bcPlan.map((bc) => ({
    'Card no': bc['Card no'], Customer: bc.party, Started: dmy(bc.start), 'Each month': bc.instalment, Months: 12, Worth: 13.5,
    'Paid so far': bc.instalment * dueDates(bc.start, 12).filter((day) => day < cutover).length,
  }));
  const loans = girviPlan.map((g) => ({
    'Book no': g.ref, Customer: g.party, Pledged: g.item, Weight: g.weight, 'Date given': dmy(daysBack(g.back)),
    Amount: g.amt, Interest: g.interest, Note: null,
  }));
  // Interest paid every few months on the older pledges, and some principal on two of them.
  const payments = [];
  for (const g of girviPlan.filter((one) => one.back > 70)) {
    for (let back = g.back - 60; back > 5; back -= whole(55, 95)) {
      payments.push({ 'Book no': g.ref, Date: dmy(daysBack(back)), Towards: 'interest', Amount: round2(g.amt * g.interest / 100 * 2) });
    }
  }
  payments.push({ 'Book no': '102', Date: dmy(daysBack(40)), Towards: 'principal', Amount: 20000 });
  payments.push({ 'Book no': '104', Date: dmy(daysBack(25)), Towards: 'more', Amount: 5000 });

  return {
    Parties: [
      ...SUPPLIERS.map((name) => ({ Name: name, Type: 'supplier', Contact: null })),
      ...CUSTOMERS.map((name) => ({ Name: name, Type: 'customer', Contact: null })),
    ],
    'Item types': [
      ...GOLD_TYPES.map((type) => ({ Name: type.name, Metal: 'Gold', Loose: 'no' })),
      ...SILVER_TYPES.map((type) => ({ Name: type.name, Metal: 'Silver', Loose: 'no' })),
      { Name: 'Mani', Metal: 'Gold', Loose: 'yes', 'Pieces per gram': 6 },
      { Name: 'Phuli', Metal: 'Gold', Loose: 'yes', Counted: 'yes' },
      { Name: 'Mani', Metal: 'Silver', Loose: 'yes', 'Pieces per gram': 3 },
    ],
    'Stock pieces': stockRows(),
    'Loose stock': [
      { 'Item type': 'Mani', Metal: 'Gold', Melting: 76, Wastage: 4, Making: 0, Weight: 18.42 },
      { 'Item type': 'Phuli', Metal: 'Gold', Melting: 91.6, Wastage: 4, Making: 0, Weight: 3.86, Pieces: 28 },
      { 'Item type': 'Mani', Metal: 'Silver', Melting: 70, Wastage: 0, Making: 0, Weight: 640.5 },
    ],
    'Misc stock': [
      { Category: 'Boxes', Item: 'Ring box', Unit: 'piece', Quantity: 45, 'Unit price': 18 },
      { Category: 'Boxes', Item: 'Necklace box', Unit: 'piece', Quantity: 20, 'Unit price': 60 },
      { Category: 'Gemstones', Item: 'Ruby', Unit: 'piece', Quantity: 8, 'Unit price': 1200 },
      { Category: 'Gemstones', Item: 'Pearl', Unit: 'piece', Quantity: 30, 'Unit price': 150 },
    ],
    Cash: [{ Where: 'vault', Amount: 185000 }, { Where: 'account', Amount: 64300 }],
    'Fine metal': [{ Metal: 'Gold', Standard: '995', Weight: 12.5 }, { Metal: 'Silver', Standard: '999', Weight: 850 }],
    Langdi: [{ Metal: 'Gold', Weight: 6.24, Purity: 75, Pieces: 3 }, { Metal: 'Silver', Weight: 1215.6, Purity: 60, Pieces: null }],
    'Old metal': [
      { Customer: 'Archana Sonawane', Date: dmy(daysBack(9)), Metal: 'Gold', Weight: 4.12, Melting: 72, Value: 36500 },
      { Customer: null, Date: dmy(daysBack(3)), Metal: 'Silver', Weight: 310, Melting: 55, Value: 26800 },
    ],
    'Gold loans': loans,
    'Gold loan payments': payments,
    Udhari: [
      { Party: 'Meena Kulkarni', Date: dmy(daysBack(48)), Amount: 18500 },
      { Party: 'Prakash Bhosale', Date: dmy(daysBack(33)), Amount: 42000 },
      { Party: 'Ganesh Kale', Date: dmy(daysBack(20)), Amount: 7600 },
      { Party: 'Shobha Kadam', Date: dmy(daysBack(11)), Amount: 12250 },
      { Party: 'Kishor Dhumal', Date: dmy(daysBack(4)), Amount: 30000 },
    ],
    Borrowed: [
      { Party: 'Nirmala Joshi', Date: dmy(daysBack(26)), Amount: 25000 },
      { Party: 'Arun Mhatre', Date: dmy(daysBack(70)), Amount: 100000 },
    ],
    'Supplier bills': [
      { Supplier: 'Om Sai Chains', 'Bill date': dmy(daysBack(14)), Metal: 'Gold', Standard: '995', Rate: 12650, 'Due fine': 18.35, 'Pay by': dmy(addDays(cutover, 25)) },
      { Supplier: 'Navkar Silver Works', 'Bill date': dmy(daysBack(8)), Metal: 'Silver', Standard: '999', Rate: 162, 'Due amount': 48600 },
    ],
    Orders: [
      { Customer: 'Asha Salunkhe', 'Order date': dmy(daysBack(18)), Item: 'Gold necklace', Metal: 'Gold', Weight: 24, Melting: 91.6, Status: 'being made', 'Booked rate': 12700, Estimate: 315000, Advance: 100000 },
      { Customer: 'Savita Kamble', 'Order date': dmy(daysBack(6)), Item: 'Silver payal, heavy', Metal: 'Silver', Weight: 120, Melting: 92.5, Status: 'order taken', Estimate: 24000, Advance: 5000 },
      { Customer: 'Vandana Pande', 'Order date': dmy(daysBack(27)), Item: 'Gold ring with name', Metal: 'Gold', Weight: 4, Melting: 91.6, Status: 'at shop', Estimate: 54000, Advance: 20000 },
    ],
    BC: bcs,
    Repairs: [
      { Customer: 'Sunita Patil', 'Item and repair': 'Chain hook broken', Received: dmy(daysBack(5)), Weight: 8.2, Status: 'sent for repair', Karigar: 'Shree Ganesh Karigar', Charge: 250 },
      { Customer: 'Rekha Wagh', 'Item and repair': 'Payal ghungroo to add', Received: dmy(daysBack(3)), Weight: 54.3, Status: 'taken', Charge: 400, Paid: 100 },
      { Customer: 'Arun Mhatre', 'Item and repair': 'Ring resizing', Received: dmy(daysBack(9)), Weight: 4.4, Status: 'repaired', Karigar: 'Shree Ganesh Karigar', Charge: 300 },
    ],
  };
}

async function writeWorkbook() {
  const data = workbookRows();
  const workbook = new ExcelJS.Workbook();
  for (const sheet of SHEETS) {
    const worksheet = workbook.addWorksheet(sheet.name);
    worksheet.addRow(sheet.columns.map((column) => column.header));
    for (const row of data[sheet.name] ?? []) {
      worksheet.addRow(sheet.columns.map((column) => row[column.header] ?? null));
    }
  }
  await workbook.xlsx.writeFile(WORKBOOK);
}

// ---- The weeks since the cutover, written the way the app's forms write them ----

async function fillDays(client, userId) {
  const q = async (text, params) => (await client.query(text, params)).rows;
  const insert = async (table, row) => {
    const keys = Object.keys(row);
    const [saved] = await q(
      `INSERT INTO "${table}" (${keys.map((key) => `"${key}"`).join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
      keys.map((key) => (row[key] !== null && typeof row[key] === 'object' ? JSON.stringify(row[key]) : row[key])),
    );
    return saved;
  };
  const audit = (tableName, row) => insert('audit_log', { table_name: tableName, record_id: row.id, action: 'insert', new_values: row, changed_by: userId });
  const cash = (direction, amt, mode, sourceTable, sourceId, desc, date) => insert('cash_ledger', {
    date, direction, amt, location: mode === 'cash' ? 'vault' : 'account', source_table: sourceTable, source_id: sourceId, desc,
  });
  const counts = {};
  const count = (what) => { counts[what] = (counts[what] ?? 0) + 1; };

  // Daily rates of fine metal, a slow drift with small daily moves, from a month before the cutover.
  const rates = new Map();
  let gold = 12480;
  let silver = 158;
  for (let day = daysBack(30); day <= today; day = addDays(day, 1)) {
    gold = Math.round(gold + between(-90, 120));
    silver = round2(silver + between(-1.5, 1.9));
    rates.set(day, { Gold: gold, Silver: silver });
    for (const [metal, rate] of Object.entries(rates.get(day))) {
      await insert('daily_rate', { date: day, metal, rate });
    }
  }

  const customers = await q(`SELECT id, name FROM entity WHERE type = 'customer'`);
  const byName = new Map(customers.map((one) => [one.name, one.id]));
  const pieces = await q(`SELECT s.id, s.metal, s.net_weight::float AS net, s.melting::float AS melting, t.name AS type
    FROM item_stock s JOIN item_type t ON t.id = s.item_type WHERE s.status = 'stock' ORDER BY t.metal, t.name, s.label`);
  const forSale = { Gold: pieces.filter((p) => p.metal === 'Gold'), Silver: pieces.filter((p) => p.metal === 'Silver') };
  const takePiece = (metal) => forSale[metal].splice(Math.floor(random() * forSale[metal].length), 1)[0];

  const bcs = await q(`SELECT id, card_no, start_date::text AS start, instalment::float AS instalment, months FROM bc`);
  const girvis = await q(`SELECT id, item, amt::float AS amt, interest::float AS interest, date FROM gold_loan WHERE status = 'active'`);
  const loans = await q(`SELECT l.id, e.name FROM loan l JOIN entity e ON e.id = l.borrower`);

  for (let day = cutover; day <= today; day = addDays(day, 1)) {
    // Closed on Tuesdays; nothing after the time it is run.
    if (new Date(`${day}T00:00:00Z`).getUTCDay() === 2) continue;
    const isToday = day === today;
    const now = new Date().toISOString();
    const when = () => {
      const moment = shopHours(day);
      return isToday && moment > now ? null : moment;
    };

    // Sale bills: one to three, a piece or two each, mostly paid at once.
    for (let n = whole(1, 3); n > 0; n--) {
      const date = when();
      if (!date) continue;
      const metal = chance(0.45) ? 'Gold' : 'Silver';
      const chosen = [takePiece(metal), ...(chance(0.3) ? [takePiece(metal)] : [])].filter(Boolean);
      if (chosen.length === 0) continue;
      const lines = chosen.map((piece) => {
        const rate = round2((rates.get(day)[metal] * piece.melting) / 100);
        const makingPct = metal === 'Gold' ? whole(12, 18) : whole(8, 15);
        const metalValue = round2(piece.net * rate);
        const makingAmt = round2((metalValue * makingPct) / 100);
        const gst = round2(((metalValue + makingAmt) * 3) / 100);
        return { item: piece.id, rate, making_pct: makingPct, metal_value: metalValue, making_amt: makingAmt, gst, amt: round2(metalValue + makingAmt + gst) };
      });
      const computed = round2(lines.reduce((sum, line) => sum + line.amt, 0));
      const discount = chance(0.6) ? round2(computed % 100) : 0;
      const total = round2(computed - discount);
      const paid = chance(0.8) ? total : Math.round((total * between(0.5, 0.8)) / 500) * 500;
      const mode = chance(0.65) ? 'cash' : 'online';
      const customer = pick(customers).id;

      await q(`UPDATE item_stock SET status = 'sold', updated_at = now() WHERE id = ANY($1)`, [chosen.map((piece) => piece.id)]);
      const bill = await insert('item_sale_bill', { date, customer, computed_amt: computed, discount, total_amt: total, paid_amt: paid });
      for (const line of lines) await insert('item_sale', { ...line, bill: bill.id });
      if (paid > 0) {
        const payment = await insert('item_sale_details', { sale: bill.id, date, amt_paid: paid, mode });
        await cash('in', paid, mode, 'item_sale_details', payment.id, 'Payment received on sale bill', date);
      }
      await audit('item_sale_bill', bill);
      count('Sale bills');
    }

    // BC instalments on the day they fall due.
    for (const bc of bcs) {
      if (!dueDates(bc.start, bc.months).includes(day)) continue;
      const date = when();
      if (!date) continue;
      const mode = chance(0.7) ? 'cash' : 'online';
      const payment = await insert('bc_payment', { bc: bc.id, date, amt: bc.instalment, mode });
      await cash('in', bc.instalment, mode, 'bc_payment', payment.id, 'BC instalment', date);
      await audit('bc_payment', payment);
      count('BC instalments');
    }

    // Now and then someone pays two months' interest on a girvi.
    if (chance(0.25) && girvis.length > 0) {
      const date = when();
      const loan = pick(girvis);
      if (date) {
        const amt = round2(loan.amt * loan.interest / 100 * 2);
        const payment = await insert('gold_loan_payment', { loan: loan.id, date, amt, type: 'interest', mode: 'cash', desc: null });
        await cash('in', amt, 'cash', 'gold_loan_payment', payment.id, 'Gold loan interest received', date);
        await audit('gold_loan_payment', payment);
        count('Girvi interest received');
      }
    }

    // Tea every day the shop is open; the bigger bills once in the three weeks.
    const tea = when();
    if (tea) {
      const amt = whole(6, 15) * 10;
      const row = await insert('expense', { date: tea, category: 'Tea', desc: null, amt, mode: 'cash', location: 'vault' });
      await cash('out', amt, 'cash', 'expense', row.id, 'Expense: Tea', tea);
      await audit('expense', row);
      count('Expenses');
    }
  }

  // A few things that happen once in three weeks, on fixed days so the story reads well.
  const once = async (offset, fn) => {
    let day = addDays(cutover, offset);
    if (new Date(`${day}T00:00:00Z`).getUTCDay() === 2) day = addDays(day, 1);
    if (day > today) return;
    await fn(at(day, whole(11, 17), whole(0, 59)));
  };
  const expense = (offset, category, desc, amt, mode) => once(offset, async (date) => {
    const row = await insert('expense', { date, category, desc, amt, mode, location: mode === 'cash' ? 'vault' : 'account' });
    await cash('out', amt, mode, 'expense', row.id, `Expense: ${category}${desc ? ` - ${desc}` : ''}`, date);
    await audit('expense', row);
    count('Expenses');
  });
  await expense(3, 'Electricity', 'MSEB bill', 3480, 'online');
  await expense(5, 'Salary', 'Shop helper', 12000, 'cash');
  await expense(5, 'Rent', null, 18000, 'online');
  await expense(12, 'Transport', 'Courier to karigar', 450, 'cash');

  await once(4, async (date) => {
    const customer = byName.get('Kavita Deshmukh');
    const loan = await insert('gold_loan', {
      customer, item: 'Gold necklace', desc: 'Book no. 111', weight: 18.6, date, amt: 85000, amt_paid: 0, interest: 2, status: 'active',
    });
    await cash('out', 85000, 'cash', 'gold_loan', loan.id, 'Gold loan given against Gold necklace', date);
    await audit('gold_loan', loan);
    count('Girvi given');
  });

  const repay = (offset, name, amt, mode) => once(offset, async (date) => {
    const loan = loans.find((one) => one.name === name);
    if (!loan) return;
    const entry = await insert('loan_entry', { loan: loan.id, date, type: 'repayment', amt, mode, note: null });
    await cash('in', amt, mode, 'loan_entry', entry.id, 'Loan repayment received', date);
    await audit('loan_entry', entry);
    count('Udhari repaid');
  });
  await repay(2, 'Meena Kulkarni', 5000, 'cash');
  await repay(9, 'Prakash Bhosale', 20000, 'online');
  await repay(16, 'Ganesh Kale', 7600, 'cash');

  return counts;
}

// ---- The read-only login the demo site connects with ----

async function makeReader(client) {
  const secret = randomBytes(24).toString('hex');
  const [{ exists }] = (await client.query(`SELECT exists(SELECT 1 FROM pg_roles WHERE rolname = $1)`, [READER])).rows;
  // A role's password cannot be a query parameter; the secret is hex, so it is safe to quote.
  await client.query(exists
    ? `ALTER ROLE ${READER} WITH LOGIN PASSWORD '${secret}'`
    : `CREATE ROLE ${READER} WITH LOGIN PASSWORD '${secret}'`);
  const database = new URL(url).pathname.slice(1);
  await client.query(`GRANT CONNECT ON DATABASE "${database}" TO ${READER}`);
  await client.query(`GRANT USAGE ON SCHEMA public TO ${READER}`);
  await client.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${READER}`);
  await client.query(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${READER}`);
  await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO ${READER}`);
  const readerUrl = new URL(url);
  readerUrl.username = READER;
  readerUrl.password = secret;
  return readerUrl.toString();
}

function saveEnv(key, value) {
  const text = readFileSync(ENV_FILE, 'utf8');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const atLine = lines.findIndex((line) => line.startsWith(`${key}=`));
  if (atLine >= 0) lines[atLine] = `${key}=${value}`;
  else lines.splice(lines.at(-1) === '' ? lines.length - 1 : lines.length, 0, `${key}=${value}`);
  writeFileSync(ENV_FILE, lines.join(eol));
}

// Signs in as the reader and tries a write, which must be refused.
async function checkReader(readerUrl) {
  const pool = new Pool({ connectionString: readerUrl });
  const client = await pool.connect();
  try {
    const [{ n }] = (await client.query(`SELECT count(*)::int AS n FROM item_stock`)).rows;
    await client.query('BEGIN');
    let refused = false;
    try {
      await client.query(`INSERT INTO misc_category (name) VALUES ('should not be saved')`);
    } catch (error) {
      refused = error.code === '42501';
    }
    await client.query('ROLLBACK');
    if (!refused) throw new Error('The read-only login was able to write. Do not use it; check the grants.');
    console.log(`Read-only login checked: it reads (${n} pieces of stock) and a write is refused.`);
  } finally {
    client.release();
    await pool.end();
  }
}

// ---- Run ----

const pool = new Pool({ connectionString: url });
const client = await pool.connect();
try {
  const tables = (await client.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`)).rows.map((row) => row.tablename);
  if (!tables.includes('users') || !tables.includes('daybook_head')) {
    throw new Error('The demo branch has no app tables. Make it in Neon as a branch of production with its data (the schema and day book heads are needed); this script empties the rest.');
  }
  const wipe = tables.filter((table) => !KEEP.has(table) && !table.startsWith('__'));
  const [{ heads }] = (await client.query(`SELECT count(*)::int AS heads FROM daybook_head`)).rows;
  console.log(`Demo branch: ${hostOf(url)}`);
  console.log(`Books opened on ${cutover}, filled to ${today}. Demo login: ${username}`);
  console.log(`Kept: ${[...KEEP].join(', ')} (${heads} day book heads). Emptied: ${wipe.length} tables.`);
  if (!apply) console.log('Dry run: nothing changed. Re-run with --apply to wipe and fill the demo branch.');
  else await fill(wipe);
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  console.error('Failed:', error.message ?? error);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}

async function fill(wipe) {
  await client.query(`TRUNCATE ${wipe.map((table) => `"${table}"`).join(', ')} RESTART IDENTITY CASCADE`);
  const [owner] = (await client.query(
    `INSERT INTO users (name, username, password_hash, role) VALUES ('Demo Owner', $1, $2, 'owner') RETURNING id`,
    [username, await bcrypt.hash(password, 10)],
  )).rows;
  console.log('Emptied, and the demo login made.');

  await writeWorkbook();
  // The opening load is the same script the shop's real books went in with, pointed at this branch.
  execFileSync(process.execPath, ['db-opening-import.js', WORKBOOK, '--cutover', cutover, '--apply'], {
    stdio: 'inherit', env: { ...process.env, DATABASE_URL: url },
  });

  await client.query('BEGIN');
  const counts = await fillDays(client, owner.id);
  await client.query('COMMIT');
  console.log('Since the cutover:');
  console.table(counts);

  const readerUrl = await makeReader(client);
  saveEnv('DATABASE_URL_DEMO_READONLY', readerUrl);
  await checkReader(readerUrl);
  console.log(`Saved DATABASE_URL_DEMO_READONLY in ${ENV_FILE}. Put it in the demo Vercel project as DATABASE_URL.`);
}
