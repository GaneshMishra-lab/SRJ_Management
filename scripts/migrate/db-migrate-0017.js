// Applies drizzle/0017_purchase_two_balances.sql in one transaction.
//   node --env-file=.env.local scripts/migrate/db-migrate-0017.js            dry run, rolled back
//   node --env-file=.env.local scripts/migrate/db-migrate-0017.js --apply    commit
// A purchase bill now owes two things: fine in grams and labour (making and extra charges) in
// rupees. New columns bill.labour, bill.fine_paid, bill_payment.fine_credit, loan_entry.bill_payment,
// and the table supplier_fine_entry. Existing bills are filled in so that bill_amt stays as it was;
// paid_amt is worked out again from the payments (fine and langdi counted in grams at the bill's rate).
// The dry run lists every bill whose amount, paid or due changes, and the bills that had a rate
// of 0 and now show their fine as still owed.
// --apply also records 0017 in drizzle's migration history, so `drizzle-kit migrate` stays in step.
import { Pool } from '@neondatabase/serverless';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const TAG = '0017_purchase_two_balances';
const apply = process.argv.includes('--apply');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const client = await pool.connect();

const others = async () => (await client.query(
  `SELECT (SELECT count(*)::int FROM bill_payment) AS payments,
          (SELECT coalesce(sum(amt), 0)::float FROM bill_payment) AS payment_amt,
          (SELECT count(*)::int FROM cash_ledger) AS cash_rows,
          (SELECT count(*)::int FROM loan_entry) AS loan_rows,
          (SELECT count(*)::int FROM item_purchased) AS items`,
)).rows[0];
const bills = async () => (await client.query(
  `SELECT b.id, b.date, e.name, b.rate::float, b.fine::float, b.bill_amt::float, b.paid_amt::float
     FROM bill b LEFT JOIN entity e ON e.id = b.supplier ORDER BY b.date`,
)).rows;

try {
  await client.query('BEGIN');

  const before = await others();
  const billsBefore = await bills();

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

  const after = await others();
  const billsAfter = new Map((await bills()).map((row) => [row.id, row]));
  const { rows: extra } = await client.query(
    `SELECT b.id, b.labour::float, b.fine_paid::float,
            (SELECT sum(i.net_weight * i.making + coalesce(i.extra_charges, 0))::float FROM item_purchased i WHERE i.bill = b.id) AS items_labour
       FROM bill b`,
  );
  const labourOf = new Map(extra.map((row) => [row.id, row]));

  console.log(`bills: ${billsBefore.length}`);
  const changed = [];
  const nowOwingFine = [];
  for (const was of billsBefore) {
    const now = billsAfter.get(was.id);
    const dueWas = (was.bill_amt ?? 0) - (was.paid_amt ?? 0);
    const dueNow = (now.bill_amt ?? 0) - (now.paid_amt ?? 0);
    if (Math.abs((was.bill_amt ?? 0) - (now.bill_amt ?? 0)) > 0.005 || Math.abs((was.paid_amt ?? 0) - (now.paid_amt ?? 0)) > 0.005) {
      changed.push({ date: was.date, supplier: was.name, billAmt: [was.bill_amt, now.bill_amt], paid: [was.paid_amt, now.paid_amt], due: [dueWas, dueNow] });
    }
    const x = labourOf.get(was.id);
    if (now.rate === null && (now.fine ?? 0) - (x.fine_paid ?? 0) > 0.0005) {
      nowOwingFine.push({ date: was.date, supplier: was.name, fineOwed: (now.fine ?? 0) - (x.fine_paid ?? 0), labour: x.labour, paid: now.paid_amt });
    }
  }
  const odd = extra.filter((row) => row.labour < 0 || (row.items_labour !== null && Math.abs(row.labour - row.items_labour) > 1));
  console.log(`bills whose amount or paid changes (want none): ${changed.length}`);
  for (const row of changed) console.log('  ', row);
  console.log(`bills with no rate that now show fine still owed: ${nowOwingFine.length}`);
  for (const row of nowOwingFine) console.log('  ', row);
  console.log(`bills whose labour differs from their items' by more than ₹1, or is below 0 (rounding on old bills): ${odd.length}`);
  for (const row of odd) console.log('  ', row);

  const { rows: cols } = await client.query(
    `SELECT count(*)::int AS n FROM information_schema.columns
      WHERE (table_name = 'bill' AND column_name IN ('labour', 'fine_paid'))
         OR (table_name = 'bill_payment' AND column_name = 'fine_credit')
         OR (table_name = 'loan_entry' AND column_name = 'bill_payment')`,
  );
  const { rows: table } = await client.query(`SELECT to_regclass('public.supplier_fine_entry') IS NOT NULL AS made`);
  const { rows: recorded } = await client.query('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations');
  console.log('before:', before);
  console.log('after: ', after);
  console.log(`new columns (want 4): ${cols[0].n} · supplier_fine_entry made: ${table[0].made}`);
  console.log(`migrations recorded: ${recorded[0].n} (journal lists ${journal.length})`);
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Payments, cash, loans or items changed: they must not.');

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
