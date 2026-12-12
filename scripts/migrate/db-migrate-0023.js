// Applies drizzle/0023_sale_gst.sql: item_sale_bill.gst_pct, set to 3 on every bill whose lines carry GST
// (so every existing bill keeps its meaning). With --prod-bills, then takes GST off every sale bill except
// the five the user named on 2026-12-12 (prod ids below): each line's GST goes into its making, so the
// line's amount, and the bill's, stay exactly as they were. A return taken off such a bill reverses no GST.
// One audit_log row per bill changed. All in one transaction.
//   node --env-file=.env.local scripts/migrate/db-migrate-0023.js [--prod-bills]            dry run, rolled back
//   node --env-file=.env.local scripts/migrate/db-migrate-0023.js [--prod-bills] --apply    commit
// Uses DATABASE_URL; set it from DATABASE_URL_PROD for prod.
import { Pool } from '@neondatabase/serverless';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const TAG = '0023_sale_gst';
// The bills that keep GST (user, 2026-12-12): Rakesh Mishra silver, Ayush Singh gold (two),
// Jay Tiwari gold and silver, MS Interiors silver.
const KEEP_GST = [
  'ac0d4b68-8112-453c-9c29-e1595ea6936e',
  '81b0ac04-0ea8-4f6d-a4db-17bfc909d5ce',
  '3d72cd9e-a5df-4ff4-80c3-a8d787b60a8a',
  '03ed3093-c623-45ee-b360-6e72b9278211',
  'a93b3975-5a8c-45e1-8e84-93ccfa141a29',
];
const OWNER_ID = 5; // ramnarayan, the owner, on prod: the audit rows are written in the owner's name
const apply = process.argv.includes('--apply');
const prodBills = process.argv.includes('--prod-bills');

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
// The line priced the app's way with no GST (lib/pricing priceSaleLine).
const priced = (metalValue, pct) => round2(metalValue + round2((metalValue * pct) / 100));
// The making % (3 decimals) that brings a line with no GST closest to its amount (lib/pricing makingPctFor).
function makingPctFor(metalValue, amt) {
  const estimate = Math.round(((amt / metalValue - 1) * 100) * 1000) / 1000;
  let best = null;
  let bestGap = Infinity;
  for (let k = -30; k <= 30; k++) {
    const pct = Math.round((estimate + k / 1000) * 1000) / 1000;
    if (pct < 0) continue;
    const gap = Math.abs(priced(metalValue, pct) - amt);
    if (gap < bestGap - 1e-9) { best = pct; bestGap = gap; }
  }
  return { pct: best, gap: bestGap };
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const client = await pool.connect();

const totals = async () => (await client.query(
  `SELECT (SELECT count(*)::int FROM item_sale_bill) AS bills,
          (SELECT coalesce(sum(total_amt), 0)::text FROM item_sale_bill) AS bill_total,
          (SELECT coalesce(sum(paid_amt), 0)::text FROM item_sale_bill) AS bill_paid,
          (SELECT coalesce(sum(amt), 0)::text FROM item_sale) AS line_total,
          (SELECT coalesce(sum(amt), 0)::text FROM sale_return) AS return_total,
          (SELECT coalesce(sum(amt), 0)::text FROM cash_ledger) AS cash_total`,
)).rows[0];

try {
  await client.query('BEGIN');
  const before = await totals();
  const journal = JSON.parse(readFileSync('drizzle/meta/_journal.json', 'utf8')).entries;

  const file = readFileSync(`drizzle/${TAG}.sql`);
  const hash = createHash('sha256').update(file).digest('hex');
  const { rows: done } = await client.query('SELECT 1 FROM drizzle.__drizzle_migrations WHERE hash = $1', [hash]);
  if (done.length > 0) console.log(`${TAG}: already recorded, skipped`);
  else {
    for (const statement of file.toString('utf8').split('--> statement-breakpoint')) await client.query(statement);
    await client.query('INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)', [hash, journal.find((e) => e.tag === TAG).when]);
    console.log(`${TAG}: run`);
  }

  if (prodBills) {
    const { rows: found } = await client.query('SELECT id FROM item_sale_bill WHERE id = ANY($1::uuid[])', [KEEP_GST]);
    if (found.length !== KEEP_GST.length) throw new Error(`Only ${found.length} of the 5 GST bills are in this database: is it prod?`);
    const { rows: bills } = await client.query(
      `SELECT b.id, b.gst_pct, e.name FROM item_sale_bill b LEFT JOIN entity e ON e.id = b.customer
        WHERE b.gst_pct IS NOT NULL AND NOT (b.id = ANY($1::uuid[])) ORDER BY b.date`, [KEEP_GST]);
    let worstGap = 0;
    for (const bill of bills) {
      const { rows: lines } = await client.query(
        'SELECT id, metal_value, making_pct, making_amt, gst, amt FROM item_sale WHERE bill = $1', [bill.id]);
      const changed = [];
      for (const line of lines) {
        const metalValue = Number(line.metal_value);
        const amt = Number(line.amt);
        const makingAmt = round2(amt - metalValue);
        const { pct, gap } = metalValue > 0 ? makingPctFor(metalValue, amt) : { pct: Number(line.making_pct), gap: 0 };
        worstGap = Math.max(worstGap, gap);
        await client.query('UPDATE item_sale SET making_amt = $2, making_pct = $3, gst = 0, updated_at = now() WHERE id = $1', [line.id, makingAmt, pct]);
        changed.push({ id: line.id, amt, before: { makingPct: line.making_pct, makingAmt: line.making_amt, gst: line.gst }, after: { makingPct: pct, makingAmt, gst: 0 } });
      }
      await client.query('UPDATE item_sale_bill SET gst_pct = NULL, updated_at = now() WHERE id = $1', [bill.id]);
      const { rows: returns } = await client.query(
        'UPDATE sale_return SET gst = 0, updated_at = now() WHERE from_bill = $1 AND gst <> 0 RETURNING id', [bill.id]);
      await client.query(
        `INSERT INTO audit_log (table_name, record_id, action, old_values, new_values, changed_by) VALUES ('item_sale_bill', $1, 'update', $2, $3, $4)`,
        [bill.id, JSON.stringify({ gstPct: Number(bill.gst_pct), lines: changed.map((c) => ({ id: c.id, ...c.before })) }),
          JSON.stringify({ gstPct: null, lines: changed.map((c) => ({ id: c.id, ...c.after })), returnsGstCleared: returns.map((r) => r.id), edited: 'GST taken off (user, 2026-12-12): GST moved into making, amount unchanged' }),
          OWNER_ID]);
      console.log(`no GST: ${bill.id.slice(0, 8)} ${bill.name} (${lines.length} lines${returns.length ? `, ${returns.length} return` : ''})`);
    }
    console.log(`bills taken off GST: ${bills.length}; worst gap if a line's making % is re-priced: ₹${worstGap.toFixed(2)}`);
  }

  const after = await totals();
  const { rows: gstState } = await client.query(
    `SELECT (b.gst_pct IS NOT NULL) AS gst, count(DISTINCT b.id)::int AS bills, coalesce(sum(s.gst), 0)::text AS line_gst
       FROM item_sale_bill b LEFT JOIN item_sale s ON s.bill = b.id GROUP BY 1 ORDER BY 1`);
  const { rows: stray } = await client.query(
    'SELECT count(*)::int AS n FROM item_sale s JOIN item_sale_bill b ON b.id = s.bill WHERE b.gst_pct IS NULL AND coalesce(s.gst, 0) <> 0');
  console.log('before:', before);
  console.log('after: ', after);
  console.table(gstState);
  for (const key of Object.keys(before)) if (before[key] !== after[key]) throw new Error(`${key} changed: it must not.`);
  if (stray[0].n > 0) throw new Error(`${stray[0].n} lines on bills without GST still carry GST.`);
  if (prodBills) {
    const { rows: kept } = await client.query('SELECT count(*)::int AS n FROM item_sale_bill WHERE gst_pct IS NOT NULL');
    if (kept[0].n !== KEEP_GST.length) throw new Error(`${kept[0].n} bills carry GST, want ${KEEP_GST.length}.`);
  }

  await client.query(apply ? 'COMMIT' : 'ROLLBACK');
  console.log(apply ? 'Applied.' : 'Dry run OK, rolled back. Re-run with --apply to commit.');
} catch (err) {
  await client.query('ROLLBACK');
  console.error('Failed, rolled back:', err);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
