/* scripts/verify-money-check-run-time-pglite.mjs
 *
 * Functional checks, on an in-process PostgreSQL (PGlite), for
 *   supabase/migrations/20261227010000_money_check_run_time_alert.sql (#1231)
 *
 * Real from the repo: the migration and its rollback, the ops-alert tables
 * (20260925120000) and the live checker (20261208042910). Stubbed:
 * fn_notify_admins, which records each page.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite   (or set PGLITE_DIR to a folder that has it)
 *   node scripts/verify-money-check-run-time-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(
  process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url
);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const read = f => fs.readFileSync(path.join(REPO, 'supabase', f), 'utf8').replace(/\r\n/g, '\n');
function between(text, start, end) {
  const a = text.indexOf(start);
  const b = text.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error(`section not found: ${start} … ${end}`);
  return text.slice(a, b);
}

const MIGRATION = read('migrations/20261227010000_money_check_run_time_alert.sql');
const ROLLBACK = read('rollbacks/production/20261227010000_money_check_run_time_alert.down.sql');
const JOB_HEALTH = read('migrations/20260925120000_job_health_monitoring.sql');
const ROUTING = read('migrations/20261021230000_admin_alert_routing.sql');
const LIFECYCLE = read('migrations/20261208042910_ops_alert_lifecycle.sql');

const db = new PGlite();
const q = async (sql, params) => (await db.query(sql, params)).rows;

let failed = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  (got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`}`);
};

await db.exec(`
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE SCHEMA auth;
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT '{}'::jsonb $$;
CREATE TABLE public.reconciliation_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), run_at timestamptz NOT NULL DEFAULT now(),
  duration_ms integer, error text);
CREATE TABLE public.pages (n serial, severity text, title text, body text);
CREATE FUNCTION public.fn_notify_admins(p_type text, p_severity text, p_title text, p_body text,
  p_data jsonb DEFAULT '{}'::jsonb, p_bounty_id uuid DEFAULT NULL) RETURNS jsonb LANGUAGE sql AS $$
  INSERT INTO public.pages (severity, title, body) VALUES (p_severity, p_title, p_body);
  SELECT '{"recipients": 1}'::jsonb $$;
`);
await db.exec(between(JOB_HEALTH, '-- 2. Tables', '-- 3. Heartbeat writer'));
await db.exec(between(ROUTING, 'ALTER TABLE public.ops_alerts\n', 'CREATE OR REPLACE FUNCTION public.fn_page_ops_alert'));
await db.exec(between(LIFECYCLE, '-- 1. Columns', '-- 4. Dashboard counts'));
await db.exec(MIGRATION);
await db.exec(MIGRATION); // idempotent re-apply

/** Runs given newest last, in seconds; `hoursAgo` moves them all back. */
const CHECKS = {
  'stripe-payout-reconciliation-run-time': (seconds, minutesAgo) =>
    q(`INSERT INTO reconciliation_reports (run_at, duration_ms) VALUES (now() - make_interval(mins => $1), $2)`, [minutesAgo, seconds * 1000]),
  'stripe-balance-sync-run-time': (seconds, minutesAgo) =>
    q(`INSERT INTO job_health (job_name, beat_at, detail) VALUES ('stripe-balance-sync', now() - make_interval(mins => $1), jsonb_build_object('duration_ms', $2::int))`, [minutesAgo, seconds * 1000]),
};
const reset = () => db.exec('TRUNCATE reconciliation_reports, job_health, ops_alerts, pages');

for (const [job, addRun] of Object.entries(CHECKS)) {
  console.log(`\n== ${job} ==`);
  const runs = async (seconds, hoursAgo = 0) => {
    await reset();
    for (const [i, s] of seconds.entries()) await addRun(s, hoursAgo * 60 + (seconds.length - i) * 15);
  };
  const state = async () =>
    (await q(`SELECT healthy, probe_error FROM public.fn_check_job_health() WHERE job_name = $1`, [job]))[0];
  const OK = { healthy: true, probe_error: null };
  const BAD = { healthy: false, probe_error: null };

  await runs([]);
  check('no runs yet: quiet (a stopped check has its own alert)', await state(), OK);
  await runs([52, 53, 52]);
  check("today's run time is fine", await state(), OK);
  await runs([95, 120, 60]);
  check('a run back under the line clears it', await state(), OK);
  await runs([50, 50, 140]);
  check('one slow run does not page', await state(), OK);
  await runs([120, 120]);
  check('two are not enough', await state(), OK);
  await runs([100, 110, 120], 25);
  check('slow runs from yesterday do not count', await state(), OK);
  await runs([50, 91, 100, 130]);
  check('three slow runs in a row fail', await state(), BAD);
  const pages = await q(`SELECT body FROM pages`);
  check('one page, with the run times', [pages.length, pages[0]?.body.includes('the last 3 runs took 91, 100, 130 seconds; the limit is 150.')], [1, true]);
}

await db.exec(ROLLBACK);
check('\nrollback removes both checks and closes their alerts', [
  (await q(`SELECT count(*)::int AS n FROM job_health_expectations WHERE job_name LIKE '%-run-time'`))[0].n,
  (await q(`SELECT count(*)::int AS n FROM ops_alerts WHERE resolved_at IS NULL`))[0].n,
], [0, 0]);

console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
