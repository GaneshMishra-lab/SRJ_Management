// Applies drizzle/0024_sale_weight_billno.sql: item_sale.sold_weight (a piece billed at other than its
// tag weight), customer address / GSTIN / PAN, and printed bill numbers. Every existing sale bill is
// numbered in its series (tax = with GST, estimate = without) and financial year, in date order,
// cancelled bills included; bill_counter is seeded with the last number of each. All in one transaction.
//   node --env-file=.env.local scripts/migrate/db-migrate-0024.js            dry run, rolled back
//   node --env-file=.env.local scripts/migrate/db-migrate-0024.js --apply    commit
// Uses DATABASE_URL (npm run db:test / db:prod / db:demo picks which).
import { Pool } from '@neondatabase/serverless';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const TAG = '0024_sale_weight_billno';
const apply = process.argv.includes('--apply');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const client = await pool.connect();

const totals = async () => (await client.query(
  `SELECT (SELECT count(*)::int FROM item_sale_bill) AS bills,
          (SELECT coalesce(sum(total_amt), 0)::text FROM item_sale_bill) AS bill_total,
          (SELECT coalesce(sum(amt), 0)::text FROM item_sale) AS line_total,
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

  const after = await totals();
  const { rows: series } = await client.query(
    `SELECT b.bill_series, b.fin_year, count(*)::int AS bills, min(b.bill_no) AS first, max(b.bill_no) AS last, c.last AS counter
       FROM item_sale_bill b LEFT JOIN bill_counter c ON c.series = b.bill_series AND c.fin_year = b.fin_year
      GROUP BY 1, 2, c.last ORDER BY 2, 1`);
  console.log('before:', before);
  console.log('after: ', after);
  console.table(series);
  for (const key of Object.keys(before)) if (before[key] !== after[key]) throw new Error(`${key} changed: it must not.`);
  const { rows: missing } = await client.query('SELECT count(*)::int AS n FROM item_sale_bill WHERE bill_no IS NULL');
  if (missing[0].n > 0) throw new Error(`${missing[0].n} bills have no number.`);
  for (const row of series) {
    if (row.first !== 1 || row.last !== row.bills || row.counter !== row.last) throw new Error(`Series ${row.bill_series} ${row.fin_year} is not 1..${row.bills}.`);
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
