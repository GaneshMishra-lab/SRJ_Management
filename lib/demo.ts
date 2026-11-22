// The public demo: a second Vercel project on its own database of made-up books, set with
// DEMO_MODE=1. It connects as a Postgres user that can only read, so nothing can be saved there;
// this only makes the app say so instead of showing a database error.
export const isDemo = process.env.DEMO_MODE === "1";

export const DEMO_MESSAGE = "This is a demo with made-up data: saving is turned off.";

// The login shown on the demo's sign-in page, so a visitor can get in without asking.
export const demoLogin = isDemo && process.env.DEMO_USERNAME && process.env.DEMO_PASSWORD
  ? { username: process.env.DEMO_USERNAME, password: process.env.DEMO_PASSWORD }
  : null;
