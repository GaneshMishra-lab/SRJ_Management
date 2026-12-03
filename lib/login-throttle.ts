import "server-only";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { loginAttempt } from "@/db/schema/entities";
import { isDemo } from "@/lib/demo";

// Wrong passwords are free up to FREE_TRIES; after that each one locks the username for
// FIRST_LOCK seconds, doubling every time (30s, 1m, 2m, 4m, 8m) up to MAX_LOCK.
// A count with no wrong try for a day starts again from zero.
const FREE_TRIES = 3;
const FIRST_LOCK = 30; // seconds
const MAX_LOCK = 15 * 60; // seconds

export type Attempt =
  | { ok: true; lockSeconds: number } // go ahead and check the password
  | { ok: false; waitSeconds: number }; // locked: do not check it

// Counts this try as a wrong one before the password is checked, in one statement that also
// refuses while the username is locked, so tries sent all at once cannot slip past the lock.
// A right password then calls clearAttempts. The demo's database is read-only, so it is not counted.
export async function beginAttempt(username: string): Promise<Attempt> {
  if (isDemo) return { ok: true, lockSeconds: 0 };

  const failures = sql`(CASE WHEN a.last_failed_at < now() - interval '1 day' THEN 1 ELSE a.failures + 1 END)`;
  const { rows } = await db.execute<{ lock_seconds: number }>(sql`
    INSERT INTO login_attempt AS a (username, failures, locked_until, last_failed_at)
    VALUES (${username}, 1, NULL, now())
    ON CONFLICT (username) DO UPDATE SET
      failures = ${failures},
      last_failed_at = now(),
      locked_until = CASE WHEN ${failures} > ${FREE_TRIES}
        THEN now() + make_interval(secs => least(${FIRST_LOCK} * power(2, ${failures} - ${FREE_TRIES} - 1), ${MAX_LOCK}))
        ELSE NULL END
    WHERE a.locked_until IS NULL OR a.locked_until <= now()
    RETURNING coalesce(ceil(extract(epoch FROM locked_until - now())), 0)::int AS lock_seconds
  `);
  if (rows.length > 0) return { ok: true, lockSeconds: rows[0].lock_seconds };

  const { rows: locked } = await db.execute<{ wait: number }>(sql`
    SELECT greatest(ceil(extract(epoch FROM locked_until - now())), 1)::int AS wait
      FROM login_attempt WHERE username = ${username}
  `);
  return { ok: false, waitSeconds: locked[0]?.wait ?? 1 };
}

export async function clearAttempts(username: string) {
  if (isDemo) return;
  await db.delete(loginAttempt).where(eq(loginAttempt.username, username));
}

export function waitText(seconds: number) {
  if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}
