// Applies drizzle/0029_return_relabel.sql: item_label_change (a returned piece's new label) and item_sale.sold_label.
//   node --env-file=.env.local scripts/migrate/db-migrate-0029.js            dry run, rolled back
//   node --env-file=.env.local scripts/migrate/db-migrate-0029.js --apply    commit
// Uses DATABASE_URL (npm run db:test / db:prod / db:demo picks which).
import { Pool } from '@neondatabase/serverless';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const TAG = '0029_return_relabel';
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
  console.log('before:', before);
  console.log('after: ', after);
  for (const key of Object.keys(before)) if (before[key] !== after[key]) throw new Error(`${key} changed: it must not.`);
  const { rows: column } = await client.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'item_sale' AND column_name = 'sold_label'");
  if (column.length !== 1) throw new Error('sold_label is missing.');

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
