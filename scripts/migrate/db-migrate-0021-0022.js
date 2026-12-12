// Applies drizzle/0021_purchase_fine_pure.sql and drizzle/0022_purchase_gst.sql in one transaction.
//   node --env-file=.env.local scripts/migrate/db-migrate-0021-0022.js            dry run, rolled back
//   node --env-file=.env.local scripts/migrate/db-migrate-0021-0022.js --apply    commit
// New columns on bill only: fine_pure (default false, so saved bills keep the old fine formula until
// edited), fine_adjustment, bill_labour and gst_pct (all nullable). No existing value is changed.
// A migration already recorded in drizzle's history is skipped. --apply records the ones it runs.
import { Pool } from '@neondatabase/serverless';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const TAGS = ['0021_purchase_fine_pure', '0022_purchase_gst'];
const apply = process.argv.includes('--apply');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const client = await pool.connect();

const snapshot = async () => (await client.query(
  `SELECT (SELECT count(*)::int FROM bill) AS bills,
          (SELECT md5(coalesce(string_agg(b::text, '|' ORDER BY id), '')) FROM bill b) AS bill_hash,
          (SELECT count(*)::int FROM audit_log) AS audit_rows`,
)).rows[0];

try {
  await client.query('BEGIN');
  const before = await snapshot();
  const journal = JSON.parse(readFileSync('drizzle/meta/_journal.json', 'utf8')).entries;

  for (const tag of TAGS) {
    const file = readFileSync(`drizzle/${tag}.sql`);
    const hash = createHash('sha256').update(file).digest('hex');
    const { rows: done } = await client.query('SELECT 1 FROM drizzle.__drizzle_migrations WHERE hash = $1', [hash]);
    if (done.length > 0) { console.log(`${tag}: already recorded, skipped`); continue; }
    for (const statement of file.toString('utf8').split('--> statement-breakpoint')) await client.query(statement);
    await client.query('INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)', [hash, journal.find((e) => e.tag === tag).when]);
    console.log(`${tag}: run`);
  }

  const after = await snapshot();
  const { rows: cols } = await client.query(
    `SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_name = 'bill' AND column_name IN ('fine_pure', 'fine_adjustment', 'bill_labour', 'gst_pct')`,
  );
  const { rows: recorded } = await client.query('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations');
  console.log('bills:', before.bills, '->', after.bills, '| audit rows:', before.audit_rows, '->', after.audit_rows);
  console.log('new bill columns present (want 4):', cols[0].n);
  console.log(`migrations recorded: ${recorded[0].n} (journal lists ${journal.length})`);
  if (before.bills !== after.bills || before.audit_rows !== after.audit_rows) throw new Error('Row counts changed: they must not.');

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
