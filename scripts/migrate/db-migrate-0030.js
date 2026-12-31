// Applies drizzle/0030_repair_karigar.sql: karigar_entry (the karigar's metal and labour account) and
// item_repairing.item (a repair of a piece from stock).
//   node --env-file=.env.local scripts/migrate/db-migrate-0030.js            dry run, rolled back
//   node --env-file=.env.local scripts/migrate/db-migrate-0030.js --apply    commit
// Uses DATABASE_URL (npm run db:test / db:prod / db:demo picks which).
import { Pool } from '@neondatabase/serverless';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const TAG = '0030_repair_karigar';
const apply = process.argv.includes('--apply');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const client = await pool.connect();

const totals = async () => (await client.query(
  `SELECT (SELECT count(*)::int FROM item_repairing) AS repairs,
          (SELECT count(*)::int FROM item_stock) AS pieces,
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
  const { rows: columns } = await client.query("SELECT 1 FROM information_schema.columns WHERE (table_name = 'item_repairing' AND column_name = 'item') OR (table_name = 'karigar_entry' AND column_name = 'fine')");
  if (columns.length !== 2) throw new Error('A new column is missing.');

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
