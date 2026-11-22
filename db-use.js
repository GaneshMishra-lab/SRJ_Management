// Switches the app, the db-*.js scripts and drizzle between the production database, the
// test branch and the demo branch, by pointing DATABASE_URL in .env.local at one of those kept beside it:
//   DATABASE_URL_PROD   the shop's real books
//   DATABASE_URL_TEST   the Neon branch "test", a copy to try things on
//   DATABASE_URL_DEMO   the Neon branch "demo", the made-up books of the public demo site
//
//   npm run db:which    which one is in use
//   npm run db:test     use the test branch
//   npm run db:prod     use production
//   npm run db:demo     use the demo branch, to run a migration on it too
//
// Only the DATABASE_URL line is rewritten; connection strings are never printed.
import { readFileSync, writeFileSync } from 'node:fs';

const FILE = '.env.local';
const target = process.argv[2];
const TARGETS = ['test', 'prod', 'demo'];
if (target && !TARGETS.includes(target)) {
  console.error('Usage: node db-use.js [test|prod|demo]');
  process.exit(1);
}

const text = readFileSync(FILE, 'utf8');
const eol = text.includes('\r\n') ? '\r\n' : '\n';
const lines = text.split(/\r?\n/);
const valueOf = (key) => {
  const line = lines.find((l) => l.startsWith(`${key}=`));
  return line === undefined ? undefined : line.slice(key.length + 1);
};
const current = valueOf('DATABASE_URL');
const prod = valueOf('DATABASE_URL_PROD');
const test = valueOf('DATABASE_URL_TEST');
const saved = { test, prod, demo: valueOf('DATABASE_URL_DEMO') };
const nameOf = (url) => TARGETS.find((name) => url && url === saved[name]) ?? 'none (DATABASE_URL matches no saved one)';

if (!target) {
  console.log(`In use: ${nameOf(current)}`);
  process.exit(0);
}

const url = saved[target];
if (!url) {
  console.error(`${FILE} has no DATABASE_URL_${target.toUpperCase()}. Add it, then run this again.`);
  process.exit(1);
}
if (url === current) {
  console.log(`Already on ${target}.`);
  process.exit(0);
}
// A DATABASE_URL that is neither saved one would be lost by switching; keep it rather than guess.
if (current && !TARGETS.some((name) => current === saved[name])) {
  console.error(`DATABASE_URL in ${FILE} matches none of DATABASE_URL_PROD, _TEST and _DEMO. Save it as one of them first.`);
  process.exit(1);
}

const at = lines.findIndex((l) => l.startsWith('DATABASE_URL='));
if (at >= 0) lines[at] = `DATABASE_URL=${url}`;
else lines.unshift(`DATABASE_URL=${url}`);
writeFileSync(FILE, lines.join(eol));
console.log(`Now on ${target}. Restart \`npm run dev\` so the app connects to it.`);
