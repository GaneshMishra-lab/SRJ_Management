// Applies drizzle/0020_sale_return.sql in one transaction.
//   node --env-file=.env.local scripts/migrate/db-migrate-0020.js            dry run, rolled back
//   node --env-file=.env.local scripts/migrate/db-migrate-0020.js --apply    commit
// A customer returning a piece against a new sale bill: the new table sale_return (one row per
// returned line), and a nullable return_bill on item_sale_details, loan_entry and
// item_repairing_payment (which bill's returned piece paid that line). No existing row is changed.
// --apply also records 0020 in drizzle's migration history, so `drizzle-kit migrate` stays in step.
import { Pool } from '@neondatabase/serverless';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const TAG = '0020_sale_return';
const apply = process.argv.includes('--apply');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const client = await pool.connect();

const counts = async () => (await client.query(
  `SELECT (SELECT count(*)::int FROM item_sale_details) AS sale_payments,
          (SELECT count(*)::int FROM loan_entry) AS loan_entries,
          (SELECT count(*)::int FROM item_repairing_payment) AS repair_payments,
          (SELECT count(*)::int FROM audit_log) AS audit_rows`,
)).rows[0];

try {
  await client.query('BEGIN');

  const before = await counts();

  const file = readFileSync(`drizzle/${TAG}.sql`);
  for (const statement of file.toString('utf8').split('--> statement-breakpoint')) {
    await client.query(statement);
  }

  const journal = JSON.parse(readFileSync('drizzle/meta/_journal.json', 'utf8')).entries;
  const entry = journal.find((e) => e.tag === TAG);
  const hash = createHash('sha256').update(file).digest('hex');
  const { rows: done } = await client.query('SELECT 1 FROM drizzle.__drizzle_migrations WHERE hash = $1', [hash]);
  if (done.length === 0) {
    await client.query('INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)', [hash, entry.when]);
  }

  const after = await counts();
  const { rows: checks } = await client.query(
    `SELECT (SELECT count(*)::int FROM information_schema.columns WHERE column_name = 'return_bill'
              AND table_name IN ('item_sale_details', 'loan_entry', 'item_repairing_payment')) AS new_columns,
            (SELECT count(*)::int FROM information_schema.tables WHERE table_name = 'sale_return') AS new_tables`,
  );
  const { rows: recorded } = await client.query('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations');

  console.log('before:', before);
  console.log('after: ', after);
  console.log('new columns and table (want 3 and 1):', checks[0]);
  console.log(`migrations recorded: ${recorded[0].n} (journal lists ${journal.length})`);
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Existing rows changed: they must not.');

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
